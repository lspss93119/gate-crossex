import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { ScannerResponse, ScannerResult, ScannerSettings } from './api.js';
import { api, ApiError } from './api.js';
import { Modal } from './leg-guard-panel.js';
import { useLanguage } from './i18n.js';
import type { PairedPositionPrefill } from './route-shared.js';
import type { ExchangeLogoId } from './exchange-logos.js';

const DEFAULT_SETTINGS: ScannerSettings = {
  minOpenInterestUsd: 1_000_000, sustainDelta7d24h: 0.002, sustainNetPer8h: 0.0001, sustainHours: 24,
  requiredDataDays: 30, entry24h: 0.001, max24h: 0.01, max7d: 0.02, minPositiveRatio7d: 0.7,
  maxPriceRange7d: 1, continuationFactor: 0.62, roundTripCost: 0.002, minEstimatedNet: 0.002,
  refreshHours: 4, showExcluded: false,
};

const CHECK_KEYS = ['every24hPositive', 'sustained', 'spreadAtMean', 'notExtreme', 'mostlyPositive'] as const;

function percent(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—';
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

function validateSettings(settings: ScannerSettings): string | null {
  const numeric = [settings.minOpenInterestUsd, settings.sustainDelta7d24h, settings.sustainNetPer8h, settings.sustainHours, settings.requiredDataDays, settings.entry24h, settings.max24h, settings.max7d, settings.minPositiveRatio7d, settings.maxPriceRange7d, settings.continuationFactor, settings.roundTripCost, settings.minEstimatedNet, settings.refreshHours];
  if (numeric.some((value) => !Number.isFinite(value))) return 'scanner_settings_invalid';
  if (settings.sustainHours < 8 || settings.requiredDataDays < 30 || settings.refreshHours < 1) return 'scanner_settings_invalid';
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
    const validationError = validateSettings(draft);
    if (validationError) { setError(validationError); return; }
    setSaving(true); setError(null);
    try { await onSave(draft); } catch (cause) { setError(cause instanceof ApiError ? cause.code : 'scanner_settings_save_failed'); } finally { setSaving(false); }
  };
  const percentField = (key: keyof ScannerSettings, label: string, description: string, step = '0.01') => <SettingField label={t(label)} description={t(description)} value={Number(draft[key]) * 100} unit="%" step={step} min="0" onChange={(value) => setPercent(key, value)} />;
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
        {percentField('roundTripCost', 'Round-trip cost', 'scanner_desc_roundtrip')}
        {percentField('minEstimatedNet', 'Minimum estimated 7d net', 'scanner_desc_min_estimated')}
      </div></section>
      <section><h3>{t('scanner_group_other')}</h3><div className="scanner-settings-grid">
        <SettingField label={t('Scan interval')} description={t('scanner_desc_scan_interval')} value={draft.refreshHours} unit={t('hours')} step="1" min="1" onChange={(value) => setNumber('refreshHours', value)} />
        <label className="scanner-settings-checkbox"><strong>{t('Show excluded pairs')}</strong><small>{t('scanner_desc_show_excluded')}</small><input type="checkbox" checked={draft.showExcluded} onChange={(event) => setDraft({ ...draft, showExcluded: event.target.checked })} /></label>
      </div></section>
    </div>
    {error && <p className="telegram-inline-error" role="alert">{t(error)}</p>}
    <footer className="scanner-settings-actions"><button type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>{t('Restore defaults')}</button><button type="button" className="telegram-primary-button" disabled={saving} onClick={() => void save()}>{saving ? t('Saving…') : t('Save')}</button></footer>
  </Modal>;
}

function ScannerDetails({ row, t }: { row: ScannerResult; t: (key: string) => string }) {
  return <div className="scanner-details-grid">
    <div><strong>{t('scanner_detail_short')}</strong><span>{venueName(row.shortVenue)} · {usd(row.shortOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_long')}</strong><span>{venueName(row.longVenue)} · {usd(row.longOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_income')}</strong><span><b className={valueClass(row.realized24h)}>{t('24H')} {percent(row.realized24h, 3)}</b> / <b className={valueClass(row.realized7d)}>{t('7D')} {percent(row.realized7d, 3)}</b></span></div>
    <div><strong>{t('Spread')}</strong><span><b className={valueClass(row.currentSpread)}>{percent(row.currentSpread, 3)}</b> / {percent(row.meanSpread7d, 3)}</span></div>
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
  const [verdict, setVerdict] = useState('all');
  const [venue, setVenue] = useState('all');
  const [minScore, setMinScore] = useState(0);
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
    try { setResponse(await api.runScanner(response.csrfToken)); } catch (cause) { setError(cause instanceof ApiError ? cause.code : 'scanner_run_failed'); } finally { setRunning(false); }
  };
  const saveSettings = async (settings: ScannerSettings) => {
    if (!response) return;
    const next = await api.updateScannerSettings(settings, response.csrfToken);
    setResponse(next); setSettingsOpen(false);
  };
  const rows = useMemo(() => (response?.results ?? []).filter((row) => (verdict === 'all' || row.verdict === verdict) && (venue === 'all' || row.shortVenue === venue || row.longVenue === venue) && row.score >= minScore), [minScore, response, venue, verdict]);
  const openStrategy = (row: ScannerResult) => onOpenStrategy({ asset: row.asset, shortVenue: safeVenue(row.shortVenue), longVenue: safeVenue(row.longVenue), executionMethod: 'Maker–Taker', makerLeg: row.makerVenue === row.shortVenue ? 'left' : 'right' });
  const progress = response?.progress;
  const progressPercent = progress && progress.total > 0 ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
  const coverageText = response?.openInterestCoverage?.map((item) => `${venueName(item.venue)} ${item.covered}/${item.total}`).join(' · ') ?? '';
  const freshnessRows = response?.dataFreshness ?? [];
  const newestDataAt = freshnessRows.flatMap((row) => [row.newestFundingAt, row.newestCandleAt, row.newestOpenInterestAt]).filter((value): value is string => Boolean(value)).sort().at(-1);
  const pendingData = freshnessRows.reduce((total, row) => total + row.staleSymbols, 0);
  const pausedVenues = freshnessRows.filter((row) => row.pausedUntil).map((row) => `${venueName(row.venue)} ${t('scanner_temporarily_limited')}`).join(' · ');
  const neverScanned = !response?.lastRunAt && progress?.status === 'idle';
  const emptyText = loading ? t('Loading scanner…') : error ? t(error) : neverScanned ? t('scanner_empty_never') : scanning ? null : rows.length === 0 ? t('scanner_empty_none') : null;

  return <main className="scanner-page" aria-labelledby="scanner-title">
    <section className="scanner-hero"><div><p className="eyebrow">{t('Read-only public market data')}</p><h1 id="scanner-title">{t('Opportunity scanner')}</h1><p>{t('This page compares the same perpetual asset across CrossEx venues using realized funding and 4-hour prices. It never places orders; use a result to prefill Strategy for your review.')}</p></div><div className="scanner-hero-actions"><button type="button" onClick={() => setSettingsOpen(true)}>{t('Scanner settings')}</button><button type="button" className="scanner-run-button telegram-primary-button" disabled={running || scanning} onClick={() => void run()}>{running || scanning ? t('Scanning…') : t('Scan now')}</button></div></section>
    <section className="scanner-status" aria-live="polite"><span>{t('Last scan')}: {response?.lastRunAt ? new Date(response.lastRunAt).toLocaleString() : '—'}</span><span>{t('Next scan')}: {response?.nextRunAt ? new Date(response.nextRunAt).toLocaleString() : '—'}</span>{coverageText && <span>{t('scanner_oi_coverage')}: {coverageText}</span>}{newestDataAt && <span>{t('scanner_data_updated')} {new Date(newestDataAt).toLocaleString()} · {pendingData} {t('scanner_contracts_pending')}</span>}{pausedVenues && <span className="negative">{pausedVenues}</span>}</section>
    {response?.lastRunAt && response.diagnostics && <details className="scanner-summary"><summary>{t('scanner_stats_title')}</summary><div className="scanner-summary-grid"><div><strong>{t('scanner_stats_evaluated')}</strong><span>{response.diagnostics.evaluatedPairs}</span></div><div><strong>{t('scanner_stats_outcomes')}</strong><span>{t('scanner_outcome_open')} {response.diagnostics.outcomes.open} · {t('scanner_outcome_spread')} {response.diagnostics.outcomes.spread} · {t('scanner_outcome_watch')} {response.diagnostics.outcomes.watch} · {t('scanner_outcome_hidden')} {response.diagnostics.outcomes.hidden}</span></div><div className="scanner-summary-wide"><strong>{t('scanner_stats_exclusions')}</strong><span>{t('scanner_exclusion_entry')} {response.diagnostics.exclusions.belowEntryGate} · {t('scanner_exclusion_history')} {response.diagnostics.exclusions.insufficientHistory} · {t('scanner_exclusion_gap')} {response.diagnostics.exclusions.dataGap} · {t('data_unavailable')} {response.diagnostics.exclusions.dataUnavailable} · {t('scanner_exclusion_range')} {response.diagnostics.exclusions.priceRange} · {t('scanner_exclusion_price')} {response.diagnostics.exclusions.missingPrice} · {t('scanner_exclusion_oi')} {response.diagnostics.exclusions.missingOi}</span></div></div></details>}
    {scanning && <section className="scanner-progress" aria-label={t('scanner_progress_label')}><div className="scanner-progress-head"><strong>{t('scanner_progress_label')}</strong><span>{progress?.completed ?? 0}/{progress?.total ?? 0}</span></div><div className="scanner-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}><i style={{ width: `${progressPercent}%` }} /></div><small>{t(progress?.phase ?? 'scanner_phase_catalog')}</small></section>}
    {response?.refreshProgress.status === 'running' && <section className="scanner-progress scanner-refresh-progress" aria-label={t('scanner_refresh_progress')}><div className="scanner-progress-head"><strong>{t('scanner_refresh_progress')}</strong><span>{response.refreshProgress.completed}/{response.refreshProgress.total}</span></div><div className="scanner-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={response.refreshProgress.total || 1} aria-valuenow={response.refreshProgress.completed}><i style={{ width: `${response.refreshProgress.total ? Math.round(response.refreshProgress.completed / response.refreshProgress.total * 100) : 0}%` }} /></div><small>{t(response.refreshProgress.phase)}</small></section>}
    <section className="scanner-filters" aria-label={t('Scanner filters')}><label>{t('Verdict')}<select value={verdict} onChange={(event) => setVerdict(event.target.value)}><option value="all">{t('All')}</option><option value="可开">{t('可开')}</option><option value="等价差">{t('等价差')}</option><option value="观察">{t('观察')}</option><option value="不列">{t('不列')}</option></select></label><label>{t('Venue')}<select value={venue} onChange={(event) => setVenue(event.target.value)}><option value="all">{t('All')}</option>{['GATE', 'BINANCE', 'OKX', 'BYBIT', 'KRAKEN', 'DERIBIT', 'HYPERLIQUID', 'LIGHTER'].map((item) => <option key={item} value={item}>{venueName(item)}</option>)}</select></label><label>{t('Minimum score')}<select value={minScore} onChange={(event) => setMinScore(Number(event.target.value))}><option value="0">0/5</option><option value="1">1/5</option><option value="2">2/5</option><option value="3">3/5</option><option value="4">4/5</option><option value="5">5/5</option></select></label></section>
    <section className="scanner-legend" aria-label={t('scanner_legend_label')}><div>{CHECK_KEYS.map((key, index) => <span key={key}><b>{['①', '②', '③', '④', '⑤'][index]}</b>{t(`scanner_check_short_${key}`)}</span>)}</div><div><span className="scanner-verdict verdict-可开">{t('可开')}</span>{t('scanner_legend_open')} <span className="scanner-verdict verdict-等价差">{t('等价差')}</span>{t('scanner_legend_spread')} <span className="scanner-verdict verdict-观察">{t('观察')}</span>{t('scanner_legend_watch')}</div></section>
    <section className="scanner-table-wrap"><table className="scanner-table"><caption className="sr-only">{t('Opportunity scanner results')}</caption><thead><tr><th>{t('Verdict')}</th><th>{t('Asset / pair')}</th><th>{t('24H')}</th><th>{t('7D')}</th><th>{t('Spread')}</th><th>{t('scanner_checks')}</th><th>{t('Score')}</th><th>{t('Est. 7d net')}</th><th /></tr></thead><tbody>{rows.map((row) => <Fragment key={row.pairKey}>
      <tr key={row.pairKey} tabIndex={0} className={expanded === row.pairKey ? 'expanded' : ''} onClick={() => setExpanded((current) => current === row.pairKey ? null : row.pairKey)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setExpanded((current) => current === row.pairKey ? null : row.pairKey); } }}>
        <td data-label={t('Verdict')}><span className={`scanner-verdict verdict-${row.verdict}`}>{t(row.verdict)}</span>{row.cooling && <small className="scanner-cooling">{t('Cooling')}</small>}</td><td data-label={t('Asset / pair')}><strong>{row.asset}</strong><small>{venueName(row.shortVenue)} {t('short')} / {venueName(row.longVenue)} {t('long')}</small></td><td data-label={t('24H')} className={valueClass(row.realized24h)}>{percent(row.realized24h)}</td><td data-label={t('7D')} className={valueClass(row.realized7d)}>{percent(row.realized7d)}</td><td data-label={t('Spread')} className={valueClass(row.currentSpread)}>{percent(row.currentSpread)} <small>/ {percent(row.meanSpread7d)}</small></td><td data-label={t('scanner_checks')}><div className="scanner-checks">{CHECK_KEYS.map((key) => <span key={key} title={checkTitle(key, t)} aria-label={checkTitle(key, t)} className={row.checks[key] ? 'pass' : 'fail'}>{row.checks[key] ? '✓' : '✗'}</span>)}</div></td><td data-label={t('Score')}>{row.score}/5</td><td data-label={t('Est. 7d net')} className={valueClass(row.estimatedNet7d)}>{percent(row.estimatedNet7d)} </td><td data-label="" className="scanner-actions"><button type="button" className="scanner-open-button" onClick={(event) => { event.stopPropagation(); openStrategy(row); }}>{t('Open Strategy')}</button></td>
      </tr>
      {expanded === row.pairKey && <tr key={`${row.pairKey}-details`} className="scanner-details-row"><td colSpan={9}><ScannerDetails row={row} t={t} /></td></tr>}
    </Fragment>)}</tbody></table>{emptyText && <div className="scanner-empty" role="status">{emptyText}{!neverScanned && !error && response?.openInterestCoverage && <small>{t('scanner_summary')}: {coverageText}</small>}</div>}</section>
    {settingsOpen && response && <SettingsDialog settings={response.settings} onClose={() => setSettingsOpen(false)} onSave={saveSettings} />}
  </main>;
}
