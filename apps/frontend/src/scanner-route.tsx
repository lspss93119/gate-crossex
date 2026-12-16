import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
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
  onePairPerAsset: true, minEstimatedNet: 0.002,
  refreshHours: 4, showExcluded: false,
};

const CHECK_KEYS = ['every24hPositive', 'sustained', 'spreadAtMean', 'notExtreme', 'mostlyPositive'] as const;

function percent(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

function valueClass(value: number): string {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

function usd(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) return `$${(value / 1_000).toFixed(0)}K`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function venueName(value: string): string {
  const names: Record<string, string> = { GATE: 'Gate', BINANCE: 'Binance', OKX: 'OKX', BYBIT: 'Bybit', KRAKEN: 'Kraken', DERIBIT: 'Deribit', HYPERLIQUID: 'Hyperliquid', LIGHTER: 'Lighter' };
  return names[value] ?? value;
}

function safeVenue(value: string): ExchangeLogoId { return value.toLowerCase() as ExchangeLogoId; }

function checkTitle(key: keyof ScannerResult['checks'], t: (value: string) => string): string {
  return t(`scanner_check_${key}`);
}

export type ScannerSortKey = 'verdict' | 'asset' | 'realized24h' | 'realized7d' | 'currentSpread' | 'positiveHours' | 'score' | 'estimatedNet7d';
export type ScannerSortDirection = 'asc' | 'desc';

const VERDICT_RANK: Record<string, number> = { '可开': 0, '等价差': 1, '观察': 2, '不列': 3 };

export function sortScannerResults(rows: readonly ScannerResult[], key: ScannerSortKey = 'verdict', direction: ScannerSortDirection = 'asc'): ScannerResult[] {
  const multiplier = direction === 'asc' ? 1 : -1;
  return [...rows].sort((left, right) => {
    const leftValue = key === 'verdict' ? VERDICT_RANK[left.verdict] ?? 99 : key === 'asset' ? left.asset : left[key];
    const rightValue = key === 'verdict' ? VERDICT_RANK[right.verdict] ?? 99 : key === 'asset' ? right.asset : right[key];
    if (key === 'positiveHours') {
      const leftMissing = leftValue === null || leftValue === undefined;
      const rightMissing = rightValue === null || rightValue === undefined;
      if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
    }
    const comparison = typeof leftValue === 'string' && typeof rightValue === 'string'
      ? leftValue.localeCompare(rightValue)
      : Number(leftValue) - Number(rightValue);
    if (comparison !== 0) return comparison * multiplier;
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

function plainPercent(value: number | null, digits = 3): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

export function estimatedNetUsd(value: number, positionSizeUsd: number): string {
  const amount = value * positionSizeUsd;
  if (!Number.isFinite(amount)) return '—';
  const absolute = Math.abs(amount);
  const rounded = absolute >= 1_000_000 ? `${(absolute / 1_000_000).toFixed(1)}M`
    : Math.round(absolute).toLocaleString('en-US');
  return `${amount > 0 ? '+' : amount < 0 ? '-' : ''}$${rounded}`;
}

const SCORE_BACKTEST: Record<number, { winRate: number; median: number }> = {
  5: { winRate: 85, median: 0.0034 },
  4: { winRate: 74, median: 0.0022 },
  3: { winRate: 66, median: 0.0015 },
  2: { winRate: 56, median: 0.0006 },
  0: { winRate: 42, median: -0.0009 },
  1: { winRate: 42, median: -0.0009 },
};

export function scoreBacktest(score: number): { winRate: number; median: number } {
  return SCORE_BACKTEST[Math.max(0, Math.min(5, Math.round(score)))] ?? SCORE_BACKTEST[0];
}

export function scannerReasonText(row: ScannerResult, t: (key: string) => string): string | null {
  const reason = row.reason;
  if (!reason) return null;
  switch (reason.code) {
    case 'excluded': return row.excludedReason ? t(row.excludedReason) : null;
    case 'spread_below_mean': return `${t('scanner_reason_spread_below_mean_prefix')}${plainPercent(reason.value)}`;
    case 'cooling': return reason.value !== null && reason.value <= 0
      ? t('scanner_reason_cooling_zero')
      : `${t('scanner_reason_cooling_prefix')}${Math.round((reason.value ?? 0) * 100)}%`;
    case 'new_listing': return `${t('scanner_reason_new_listing_prefix')}${Math.round(reason.value ?? 0)}${t('scanner_reason_new_listing_suffix')}`;
    case 'cost_too_high': return `${t('scanner_reason_cost_too_high_prefix')}${plainPercent(reason.value, 2)}${t('scanner_reason_cost_too_high_suffix')}`;
    case 'estimate_too_low': return t('scanner_reason_estimate_too_low');
    case 'entry_gate': return `${t('scanner_reason_entry_gate_prefix')}${plainPercent(reason.value, 2)}${t('scanner_reason_entry_gate_suffix')}`;
    case 'failed_checks': return `${t('scanner_reason_failed_checks_prefix')}${reason.failedChecks.map((check) => ['①', '②', '③', '④', '⑤'][check - 1] ?? check).join('')}`;
    default: return null;
  }
}

export function intervalLabel(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : `${value}h`;
}

export function hiddenBetterVerdict(rows: readonly ScannerResult[], displayed: ScannerResult): { verdict: string; count: number } | null {
  const better = rows.filter((row) => (VERDICT_RANK[row.verdict] ?? 99) < (VERDICT_RANK[displayed.verdict] ?? 99));
  if (better.length === 0) return null;
  const bestRank = Math.min(...better.map((row) => VERDICT_RANK[row.verdict] ?? 99));
  const verdict = Object.keys(VERDICT_RANK).find((key) => VERDICT_RANK[key] === bestRank) ?? better[0].verdict;
  return { verdict, count: better.filter((row) => row.verdict === verdict).length };
}

/** `rows` is already filtered. Assets are ordered by the pair they display, not by a collapsed one. */
export function groupScannerRows(
  rows: readonly ScannerResult[], onePairPerAsset: boolean, expandedAssets: ReadonlySet<string>,
  sortKey: ScannerSortKey = 'verdict', sortDirection: ScannerSortDirection = 'asc',
): Array<{ row: ScannerResult; hidden: boolean; hiddenRows: ScannerResult[] }> {
  if (!onePairPerAsset) return sortScannerResults(rows, sortKey, sortDirection).map((row) => ({ row, hidden: false, hiddenRows: [] }));
  const groups = new Map<string, ScannerResult[]>();
  for (const row of sortScannerResults(rows, 'estimatedNet7d', 'desc')) {
    const group = groups.get(row.asset);
    if (group) group.push(row); else groups.set(row.asset, [row]);
  }
  const displayed = [...groups.values()].flatMap((group) => group.slice(0, 1));
  return sortScannerResults(displayed, sortKey, sortDirection).flatMap((row) => {
    const hiddenRows = (groups.get(row.asset) ?? []).slice(1);
    return [{ row, hidden: false, hiddenRows }, ...(expandedAssets.has(row.asset) ? hiddenRows.map((other) => ({ row: other, hidden: true, hiddenRows: [] })) : [])];
  });
}

export function scannerSummaryText(rows: readonly ScannerResult[], t: (key: string) => string): string {
  const open = rows.filter((row) => row.verdict === '可开').length;
  const watch = rows.filter((row) => row.verdict === '观察').length;
  const spread = rows.filter((row) => row.verdict === '等价差').length;
  const lead = open === 0 ? t('scanner_summary_current') : `${t('scanner_outcome_open')} ${open}`;
  return `${lead} · ${t('scanner_outcome_watch')} ${watch} · ${t('scanner_outcome_spread')} ${spread}`;
}

export function scannerDataStatus(
  freshness: ScannerResponse['dataFreshness'],
  refreshStatus: ScannerResponse['refreshProgress']['status'],
  t: (key: string) => string,
  now = Date.now(),
): string {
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

interface SettingFieldProps {
  label: string;
  description: string;
  value: number;
  unit?: string;
  step?: string;
  min?: string;
  max?: string;
  onChange: (value: string) => void;
}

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

function ScannerDetails({ row, fixedRoundTripCost, t }: { row: ScannerResult; fixedRoundTripCost: number; t: (key: string) => string }) {
  return <div className="scanner-details-grid">
    <div><strong>{t('scanner_detail_short')}</strong><span>{venueName(row.shortVenue)} · {t('short')} · {t('scanner_funding_rate')} {percent(row.shortFundingRate8h, 3)}/8h · {intervalLabel(row.shortFundingIntervalHours)} · OI {usd(row.shortOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_long')}</strong><span>{venueName(row.longVenue)} · {t('long')} · {t('scanner_funding_rate')} {percent(row.longFundingRate8h, 3)}/8h · {intervalLabel(row.longFundingIntervalHours)} · OI {usd(row.longOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_income')}</strong><span><b className={valueClass(row.realized24h)}>{t('24H')} {percent(row.realized24h, 3)}</b> / <b className={valueClass(row.realized7d)}>{t('7D')} {percent(row.realized7d, 3)}</b></span></div>
    <div><strong>{t('Spread')}</strong><span><b className={valueClass(row.currentSpread)}>{percent(row.currentSpread, 3)}</b> / {percent(row.meanSpread7d, 3)} {!row.priceIsLive && <small className="scanner-non-live-tag">{t('scanner_price_not_live')}</small>}</span></div>
    <div><strong>{t('scanner_detail_cost')}</strong><span>{plainPercent(row.roundTripCost ?? fixedRoundTripCost)} · {row.costIsLive ? t('scanner_cost_live') : t('scanner_cost_fixed')}</span></div>
    {row.targetSpread !== null && <div><strong>{t('scanner_detail_target_spread')}</strong><span>{percent(row.targetSpread, 3)}</span></div>}
    {row.cooling && <div><strong>{t('Cooling')}</strong><span>{t('scanner_detail_cooling')}</span></div>}
    {row.excludedReason && <div className="scanner-detail-wide"><strong>{t('scanner_detail_excluded')}</strong><span>{t(row.excludedReason)}</span></div>}
  </div>;
}

export function ScannerView({ onOpenStrategy }: { onOpenStrategy: (prefill: PairedPositionPrefill) => void }) {
  const { t } = useLanguage();
  const [response, setResponse] = useState<ScannerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [expandedAssets, setExpandedAssets] = useState<Set<string>>(() => new Set());
  const [verdict, setVerdict] = useState('all');
  const [venue, setVenue] = useState('all');
  const [minScore, setMinScore] = useState(0);
  const [sortKey, setSortKey] = useState<ScannerSortKey>('verdict');
  const [sortDirection, setSortDirection] = useState<ScannerSortDirection>('asc');
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => api.scanner().then(setResponse).catch((cause) => setError(cause instanceof ApiError ? cause.code : 'Backend unavailable')).finally(() => setLoading(false)), []);
  const scanning = response?.progress.status === 'running';
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, scanning ? 1_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [refresh, scanning]);

  const run = async () => {
    if (!response) return;
    setRunning(true); setError(null);
    try { setResponse(await api.runScanner(response.csrfToken)); } catch (cause) { setError(cause instanceof ApiError ? apiErrorMessage(cause) : 'scanner_run_failed'); } finally { setRunning(false); }
  };
  const saveSettings = async (settings: ScannerSettings) => {
    if (!response) return;
    const next = await api.updateScannerSettings(settings, response.csrfToken);
    setResponse(next); setSettingsOpen(false);
  };
  const rows = useMemo(() => (response?.results ?? []).filter((row) => (verdict === 'all' || row.verdict === verdict) && (venue === 'all' || row.shortVenue === venue || row.longVenue === venue) && row.score >= minScore), [minScore, response, venue, verdict]);
  const onePairPerAsset = response?.settings.onePairPerAsset ?? DEFAULT_SETTINGS.onePairPerAsset;
  const visibleRows = useMemo(() => groupScannerRows(rows, onePairPerAsset, expandedAssets, sortKey, sortDirection), [expandedAssets, onePairPerAsset, rows, sortDirection, sortKey]);
  const openStrategy = (row: ScannerResult) => onOpenStrategy({ asset: row.asset, shortVenue: safeVenue(row.shortVenue), longVenue: safeVenue(row.longVenue), executionMethod: 'Maker–Taker', makerLeg: row.makerVenue === row.shortVenue ? 'left' : 'right' });
  const progress = response?.progress;
  const progressPercent = progress && progress.total > 0 ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
  const coverageText = response?.openInterestCoverage?.map((item) => `${venueName(item.venue)} ${item.covered}/${item.total}`).join(' · ') ?? '';
  const freshnessRows = response?.dataFreshness ?? [];
  const newestDataAt = freshnessRows.flatMap((row) => [row.newestFundingAt, row.newestCandleAt, row.newestOpenInterestAt]).filter((value): value is string => Boolean(value)).sort().at(-1);
  const dataStatus = scannerDataStatus(freshnessRows, response?.refreshProgress.status ?? 'idle', t);
  const neverScanned = !response?.lastRunAt && progress?.status === 'idle';
  const emptyText = loading ? t('Loading scanner…') : error ? t(error) : neverScanned ? t('scanner_empty_never') : scanning ? t('scanner_empty_loading') : rows.length === 0 ? t('scanner_empty_none') : null;
  const sort = (key: ScannerSortKey) => {
    if (sortKey === key) setSortDirection((current) => current === 'asc' ? 'desc' : 'asc');
    else { setSortKey(key); setSortDirection(key === 'asset' ? 'asc' : key === 'verdict' ? 'asc' : 'desc'); }
  };
  const sortLabel = (key: ScannerSortKey, label: string) => <button type="button" className={`scanner-sort-button ${sortKey === key ? 'active' : ''}`} data-sort-direction={sortKey === key ? sortDirection : 'none'} onClick={() => sort(key)} aria-label={`${t('scanner_sort_by')} ${label}`}>{label}</button>;
  const sortAria = (key: ScannerSortKey): 'none' | 'ascending' | 'descending' => sortKey === key ? sortDirection === 'asc' ? 'ascending' : 'descending' : 'none';

  return <main className="scanner-page" aria-labelledby="scanner-title">
    <section className="scanner-hero"><div className="scanner-hero-main"><div className="scanner-title-row"><h1 id="scanner-title">{t('Opportunity scanner')}</h1><span className="scanner-readonly-chip">{t('scanner_readonly_chip')}</span></div><p>{t('scanner_description_short')}</p></div><div className="scanner-hero-actions"><button type="button" onClick={() => setSettingsOpen(true)}>{t('Scanner settings')}</button><button type="button" className="scanner-run-button telegram-primary-button" disabled={running || scanning} onClick={() => void run()}>{running || scanning ? t('Scanning…') : t('Scan now')}</button></div></section>
    <section className="scanner-status" aria-live="polite"><span>{t('Last scan')}: {response?.lastRunAt ? new Date(response.lastRunAt).toLocaleString() : '—'}</span><span>{t('Next scan')}: {response?.nextRunAt ? new Date(response.nextRunAt).toLocaleString() : '—'}</span><span className={dataStatus.includes(t('scanner_temporarily_limited')) ? 'negative' : ''}>{dataStatus}{newestDataAt && <> · {t('scanner_data_updated')} {new Date(newestDataAt).toLocaleString()}</>}</span>{(scanning || response?.refreshProgress.status === 'running') && <span className="scanner-inline-progress"><span>{scanning ? `${progress?.completed ?? 0}/${progress?.total ?? 0}` : `${response?.refreshProgress.completed ?? 0}/${response?.refreshProgress.total ?? 0}`}</span><i style={{ width: `${scanning ? progressPercent : response?.refreshProgress.total ? Math.round((response.refreshProgress.completed / response.refreshProgress.total) * 100) : 0}%` }} /></span>}</section>
    {response?.lastRunAt && response.diagnostics && <details className="scanner-summary"><summary>{t('scanner_stats_title')}</summary><div className="scanner-summary-grid"><div className="scanner-funnel"><strong>{t('scanner_funnel')}</strong><span>{t('scanner_funnel_candidates')} {response.diagnostics.candidatePairs} → {t('scanner_funnel_data')} {response.diagnostics.dataAvailablePairs} → {t('scanner_funnel_scored')} {response.diagnostics.scoredPairs} → {t('scanner_funnel_listed')} {response.diagnostics.listedPairs}</span></div><div><strong>{t('scanner_stats_outcomes')}</strong><span>{t('scanner_outcome_open')} {response.diagnostics.outcomes.open} · {t('scanner_outcome_spread')} {response.diagnostics.outcomes.spread} · {t('scanner_outcome_watch')} {response.diagnostics.outcomes.watch}</span></div><div className="scanner-summary-wide"><strong>{t('scanner_stats_exclusions')}</strong><span>{t('scanner_exclusion_oi')} {response.diagnostics.exclusions.missingOi} · {t('data_unavailable')} {response.diagnostics.exclusions.dataUnavailable} · {t('scanner_exclusion_history')} {response.diagnostics.exclusions.insufficientHistory} · {t('scanner_exclusion_gap')} {response.diagnostics.exclusions.dataGap} · {t('scanner_exclusion_price')} {response.diagnostics.exclusions.missingPrice} · {t('scanner_exclusion_range')} {response.diagnostics.exclusions.priceRange} · {t('scanner_exclusion_entry')} {response.diagnostics.exclusions.belowEntryGate}</span></div><div className="scanner-summary-wide"><strong>{t('scanner_oi_coverage')}</strong><span>{coverageText || '—'}</span></div></div></details>}
    {(scanning || response?.refreshProgress.status === 'running') && <small className="sr-only">{t(scanning ? (progress?.phase ?? 'scanner_phase_catalog') : response?.refreshProgress.phase ?? 'scanner_refresh_idle')}</small>}
    <section className="scanner-toolbar"><div className="scanner-filters" aria-label={t('Scanner filters')}><label>{t('Verdict')}<select value={verdict} onChange={(event) => setVerdict(event.target.value)}><option value="all">{t('All')}</option><option value="可开">{t('可开')}</option><option value="等价差">{t('等价差')}</option><option value="观察">{t('观察')}</option><option value="不列">{t('不列')}</option></select></label><label>{t('Venue')}<select value={venue} onChange={(event) => setVenue(event.target.value)}><option value="all">{t('All')}</option>{['GATE', 'BINANCE', 'OKX', 'BYBIT', 'KRAKEN', 'DERIBIT', 'HYPERLIQUID', 'LIGHTER'].map((item) => <option key={item} value={item}>{venueName(item)}</option>)}</select></label><label>{t('Minimum score')}<select value={minScore} onChange={(event) => setMinScore(Number(event.target.value))}><option value="0">0/5</option><option value="1">1/5</option><option value="2">2/5</option><option value="3">3/5</option><option value="4">4/5</option><option value="5">5/5</option></select></label></div><div className="scanner-legend" aria-label={t('scanner_legend_label')}><div>{CHECK_KEYS.map((key, index) => <span key={key}><b>{['①', '②', '③', '④', '⑤'][index]}</b>{t(`scanner_check_short_${key}`)}</span>)}</div><div><span className="scanner-verdict verdict-可开">{t('可开')}</span>{t('scanner_legend_open')} <span className="scanner-verdict verdict-等价差">{t('等价差')}</span>{t('scanner_legend_spread')} <span className="scanner-verdict verdict-观察">{t('观察')}</span>{t('scanner_legend_watch')} <span className="scanner-cooling" title={t('scanner_detail_cooling')}>{t('Cooling')}</span>{t('scanner_legend_cooling')}</div></div></section>
    <p className="scanner-table-summary">{scannerSummaryText(rows, t)}</p>
    <section className="scanner-table-wrap"><table className="scanner-table"><caption className="sr-only">{t('Opportunity scanner results')}</caption><colgroup><col className="scanner-col-verdict" /><col className="scanner-col-asset" /><col className="scanner-col-number" /><col className="scanner-col-number" /><col className="scanner-col-spread" /><col className="scanner-col-duration" /><col className="scanner-col-checks" /><col className="scanner-col-score" /><col className="scanner-col-net" /><col className="scanner-col-action" /><col className="scanner-col-spacer" /></colgroup><thead><tr><th aria-sort={sortAria('verdict')}>{sortLabel('verdict', t('Verdict'))}</th><th aria-sort={sortAria('asset')}>{sortLabel('asset', t('Asset / pair'))}</th><th aria-sort={sortAria('realized24h')}>{sortLabel('realized24h', t('24H'))}</th><th aria-sort={sortAria('realized7d')}>{sortLabel('realized7d', t('7D'))}</th><th aria-sort={sortAria('currentSpread')} title={t('scanner_spread_help')}>{sortLabel('currentSpread', t('Spread'))}</th><th aria-sort={sortAria('positiveHours')} title={t('scanner_positive_hours_help')}>{sortLabel('positiveHours', t('scanner_duration'))}</th><th><span className="scanner-check-header" title={t('scanner_checks')}>{CHECK_KEYS.map((key, index) => <b key={key} title={checkTitle(key, t)}>{['①', '②', '③', '④', '⑤'][index]}</b>)}</span></th><th aria-sort={sortAria('score')}>{sortLabel('score', t('Score'))}</th><th aria-sort={sortAria('estimatedNet7d')}>{sortLabel('estimatedNet7d', t('Est. 7d net'))}</th><th /><th className="scanner-table-spacer" aria-hidden="true" /></tr></thead><tbody>{visibleRows.map(({ row, hidden, hiddenRows }) => {
      const reason = scannerReasonText(row, t);
      const backtest = scoreBacktest(row.score);
      const better = hiddenBetterVerdict(hiddenRows, row);
      const intervalsDiffer = row.shortFundingIntervalHours !== null && row.longFundingIntervalHours !== null && row.shortFundingIntervalHours !== row.longFundingIntervalHours;
      return <Fragment key={row.pairKey}>
      <tr key={row.pairKey} tabIndex={0} className={`${hidden ? 'scanner-row-hidden-pair ' : ''}${expanded === row.pairKey ? 'expanded' : ''}`} onClick={() => setExpanded((current) => current === row.pairKey ? null : row.pairKey)} onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setExpanded((current) => current === row.pairKey ? null : row.pairKey); } }}>
        <td data-label={t('Verdict')}><span className={`scanner-verdict verdict-${row.verdict}`}>{t(row.verdict)}</span>{row.cooling && row.reason?.code !== 'cooling' && <small className="scanner-cooling" title={t('scanner_detail_cooling')}>{t('Cooling')}</small>}{reason && <small className="scanner-reason">{reason}</small>}</td><td data-label={t('Asset / pair')}><div className="scanner-asset-heading"><strong>{row.asset}</strong>{intervalsDiffer && <small className="scanner-interval-tag">{intervalLabel(row.shortFundingIntervalHours)}/{intervalLabel(row.longFundingIntervalHours)}</small>}</div><small className="scanner-leg-line">{venueName(row.shortVenue)} {t('short')} · {t('scanner_funding_rate')} {percent(row.shortFundingRate8h, 3)}/8h · {intervalLabel(row.shortFundingIntervalHours)} · OI {usd(row.shortOpenInterestUsd)}</small><small className="scanner-leg-line">{venueName(row.longVenue)} {t('long')} · {t('scanner_funding_rate')} {percent(row.longFundingRate8h, 3)}/8h · {intervalLabel(row.longFundingIntervalHours)} · OI {usd(row.longOpenInterestUsd)}</small>{!hidden && hiddenRows.length > 0 && <button type="button" className="scanner-other-pairs" aria-expanded={expandedAssets.has(row.asset)} onClick={(event) => { event.stopPropagation(); setExpandedAssets((current) => { const next = new Set(current); if (next.has(row.asset)) next.delete(row.asset); else next.add(row.asset); return next; }); }}>{t('scanner_other_pairs')} {hiddenRows.length} {t('scanner_pair_unit')}{better ? `${t('scanner_including_prefix')}${t(better.verdict)} ${better.count}${t('scanner_including_suffix')}` : ''}</button>}</td><td data-label={t('24H')} className={valueClass(row.realized24h)}>{percent(row.realized24h)}</td><td data-label={t('7D')} className={valueClass(row.realized7d)}>{percent(row.realized7d)}</td><td data-label={t('Spread')} className={valueClass(row.currentSpread)}><strong>{percent(row.currentSpread)}</strong><small>{t('scanner_spread_mean')} {percent(row.meanSpread7d)} {!row.priceIsLive && <span className="scanner-non-live-tag">{t('scanner_price_not_live')}</span>}</small></td><td data-label={t('scanner_duration')}>{formatPositiveHours(row.positiveHours, row.positiveHoursCapped, t)}</td><td data-label={t('scanner_checks')}><div className="scanner-checks">{CHECK_KEYS.map((key, index) => <span key={key} title={checkTitle(key, t)} aria-label={`${['①', '②', '③', '④', '⑤'][index]} ${checkTitle(key, t)}`} className={row.checks[key] ? 'pass' : 'fail'}>{row.checks[key] ? '✓' : '✗'}</span>)}</div></td><td data-label={t('Score')} title={`${t('scanner_score_median')} ${percent(backtest.median, 2)} · ${t('scanner_score_historical')}`}><strong>{row.score}/5</strong><small className="scanner-score-backtest">{t('scanner_win_rate')} {backtest.winRate}%</small></td><td data-label={t('Est. 7d net')} className={valueClass(row.estimatedNet7d)}><strong>{percent(row.estimatedNet7d)} · {estimatedNetUsd(row.estimatedNet7d, response?.settings.positionSizeUsd ?? DEFAULT_SETTINGS.positionSizeUsd)}</strong></td><td data-label="" className="scanner-actions"><button type="button" className={row.verdict === '可开' ? 'scanner-open-button scanner-open-button-primary' : 'scanner-open-link'} onClick={(event) => { event.stopPropagation(); openStrategy(row); }}>{t('Open Strategy')}</button></td><td aria-hidden="true" />
      </tr>
      {expanded === row.pairKey && <tr key={`${row.pairKey}-details`} className="scanner-details-row"><td colSpan={11}><ScannerDetails row={row} fixedRoundTripCost={response?.settings.roundTripCost ?? DEFAULT_SETTINGS.roundTripCost} t={t} /></td></tr>}
    </Fragment>;
    })}</tbody></table>{emptyText && <div className="scanner-empty" role="status">{emptyText}{!neverScanned && !error && response?.openInterestCoverage && <small>{t('scanner_summary')}: {coverageText}</small>}</div>}</section>
    {settingsOpen && response && <SettingsDialog settings={response.settings} onClose={() => setSettingsOpen(false)} onSave={saveSettings} />}
  </main>;
}
