import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { HedgeGroup, LegGuardResponse, LegGuardSettings, TradingMode } from './api.js';
import { VenueCell, exchanges, formatAmount, symbolParts } from './route-shared.js';
import { useLanguage } from './i18n.js';
import type { PositionTableRow } from './strategy-positions.js';

export const DEFAULT_LEG_GUARD_SETTINGS: LegGuardSettings = {
  imbalancePct: '5',
  graceSeconds: 30,
  adlWarnRank: 4,
  makerWaitSeconds: 10,
  maxAttempts: 3,
};

export interface HedgePositionPair {
  asset: string;
  short: PositionTableRow;
  long: PositionTableRow;
}

/** Every same-asset short/long pair whose symbols are not already in a hedge group. */
export function hedgePositionPairs(rows: readonly PositionTableRow[], groups: readonly HedgeGroup[]): HedgePositionPair[] {
  const boundSymbols = new Set(groups.flatMap((group) => [group.leftSymbol, group.rightSymbol]));
  const byAsset = new Map<string, PositionTableRow[]>();
  for (const row of rows) {
    if (boundSymbols.has(row.symbol)) continue;
    const assetRows = byAsset.get(row.asset) ?? [];
    assetRows.push(row);
    byAsset.set(row.asset, assetRows);
  }
  return [...byAsset.entries()].flatMap(([asset, assetRows]) => {
    const shorts = assetRows.filter((row) => row.side === 'Short');
    const longs = assetRows.filter((row) => row.side === 'Long');
    return shorts.flatMap((short) => longs.map((long) => ({ asset, short, long })));
  });
}

/** Human-readable validation of the five thresholds; null when they can be saved. */
export function legGuardSettingsError(settings: LegGuardSettings): string | null {
  const imbalance = Number(settings.imbalancePct);
  if (!/^\d+(?:\.\d+)?$/.test(settings.imbalancePct) || imbalance <= 0 || imbalance > 100) {
    return 'Imbalance threshold must be between 0 and 100%.';
  }
  if (!Number.isInteger(settings.graceSeconds) || settings.graceSeconds < 0 || settings.graceSeconds > 3600) {
    return 'Grace period must be a whole number from 0 to 3600 seconds.';
  }
  if (!Number.isInteger(settings.adlWarnRank) || settings.adlWarnRank < 1 || settings.adlWarnRank > 5) {
    return 'ADL warning rank must be from 1 to 5.';
  }
  if (!Number.isInteger(settings.makerWaitSeconds) || settings.makerWaitSeconds < 0 || settings.makerWaitSeconds > 300) {
    return 'Maker wait must be a whole number from 0 to 300 seconds.';
  }
  if (!Number.isInteger(settings.maxAttempts) || settings.maxAttempts < 1 || settings.maxAttempts > 10) {
    return 'Maximum attempts must be from 1 to 10.';
  }
  return null;
}

const STATUS_LABEL: Record<HedgeGroup['status'], string> = {
  normal: 'Normal',
  warning: 'Warning',
  single_leg: 'Single leg',
};

/** Translate the backend's machine reasons into a short sentence for the user. */
export function legGuardReasonText(reason: string | null | undefined, t: (key: string) => string): string | null {
  if (!reason) return null;
  const adlRank = /^ADL rank (\d+)$/.exec(reason);
  if (adlRank) return t('ADL rank is {rank}; this leg may be auto-deleveraged').replace('{rank}', adlRank[1] ?? '');
  const attribute = /^CrossEx order attribute (LIQ|REDUCE|ADL)$/.exec(reason);
  if (attribute) {
    return t(attribute[1] === 'ADL'
      ? 'A leg was auto-deleveraged (ADL)'
      : 'A leg was liquidated');
  }
  return t(reason);
}

function venueName(code: string): string {
  return exchanges.find((exchange) => exchange.id === code.toLowerCase())?.name ?? code;
}

function Venue({ code }: { code: string }) {
  const exchange = exchanges.find((item) => item.id === code.toLowerCase());
  return <VenueCell id={code.toLowerCase()} name={exchange?.name ?? code} short={exchange?.short ?? code.slice(0, 2)} />;
}

function usd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function quantityText(value: string | number | undefined): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? formatAmount(Math.abs(parsed), 8) : '—';
}

function differenceText(value: string | number | undefined): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${parsed.toFixed(2)}%` : '—';
}

interface LegView {
  venue: string;
  symbol: string;
  quantity: string;
  value: number | null;
}

function groupLegs(group: HedgeGroup, rows: readonly PositionTableRow[]): { short: LegView; long: LegView } {
  const valueOf = (symbol: string): number | null => {
    const row = rows.find((candidate) => candidate.symbol === symbol);
    return row ? Math.abs(row.value) : null;
  };
  const left: LegView = {
    venue: symbolParts(group.leftSymbol).venue,
    symbol: group.leftSymbol,
    quantity: quantityText(group.leftQuantity ?? group.leftTargetQuantity),
    value: valueOf(group.leftSymbol),
  };
  const right: LegView = {
    venue: symbolParts(group.rightSymbol).venue,
    symbol: group.rightSymbol,
    quantity: quantityText(group.rightQuantity ?? group.rightTargetQuantity),
    value: valueOf(group.rightSymbol),
  };
  return group.leftDirection === 'SHORT' ? { short: left, long: right } : { short: right, long: left };
}

function LegCell({ leg, asset }: { leg: LegView; asset: string }) {
  return <div className="leg-guard-leg">
    <Venue code={leg.venue} />
    <small>{leg.quantity} {asset} · {usd(leg.value)}</small>
  </div>;
}

export function Modal({ labelledBy, onClose, children, wide = false, className = '' }: { labelledBy: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string }) {
  const dialogRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const content = <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section
      className={`transfer-confirm-modal leg-guard-modal${wide ? ' wide' : ''}${className ? ` ${className}` : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      tabIndex={-1}
      ref={dialogRef}
    >
      {children}
    </section>
  </div>;
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}

type PendingAction =
  | { kind: 'enable'; group: HedgeGroup }
  | { kind: 'unbind'; group: HedgeGroup }
  | { kind: 'settings' };

export interface LegGuardPanelProps {
  legGuard: LegGuardResponse;
  positionRows: readonly PositionTableRow[];
  tradingMode: TradingMode | null;
  bindError: string | null;
  onBind: (pair: HedgePositionPair) => Promise<void>;
  onSetAutoFlatten: (group: HedgeGroup, enabled: boolean) => Promise<void>;
  onUnbind: (group: HedgeGroup) => Promise<void>;
  onSaveSettings: (settings: LegGuardSettings) => Promise<void>;
}

export function LegGuardPanel({
  legGuard, positionRows, tradingMode, bindError, onBind, onSetAutoFlatten, onUnbind, onSaveSettings,
}: LegGuardPanelProps) {
  const { t } = useLanguage();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<LegGuardSettings>(legGuard.settings);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const pairs = useMemo(() => hedgePositionPairs(positionRows, legGuard.groups), [positionRows, legGuard.groups]);
  const settings = legGuard.settings;
  const live = tradingMode === 'live';

  const close = () => { if (!busy) { setPending(null); setSettingsError(null); } };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); setPending(null); } finally { setBusy(false); }
  };

  const openSettings = () => { setDraft(settings); setSettingsError(null); setPending({ kind: 'settings' }); };
  const saveSettings = async () => {
    const error = legGuardSettingsError(draft);
    if (error) { setSettingsError(t(error)); return; }
    setBusy(true);
    try {
      await onSaveSettings(draft);
      setPending(null);
    } catch (failure) {
      setSettingsError(`${t('Save failed')}: ${failure instanceof Error ? t(failure.message) : t('request_failed')}`);
    } finally {
      setBusy(false);
    }
  };

  return <section className="leg-guard" aria-label={t('Single-leg protection')}>
    <header className="leg-guard-toolbar">
      <p>{t('Watches each bound pair. If a leg is liquidated, auto-deleveraged or noticeably reduced, the group turns red and its strategy is paused.')}</p>
      <button type="button" className="leg-guard-settings-button" onClick={openSettings}>
        <span>{t('Protection settings')}</span>
        <small>{t('Imbalance {pct}% · grace {sec}s').replace('{pct}', settings.imbalancePct).replace('{sec}', String(settings.graceSeconds))}</small>
      </button>
    </header>

    <div className="leg-guard-block">
      <h3>{t('Hedge groups')} <span>{legGuard.groups.length}</span></h3>
      {legGuard.groups.length === 0
        ? <p className="leg-guard-empty">{t('No hedge groups yet. Bind a pair from the list below to start monitoring it.')}</p>
        : <div className="positions-table table-wrap leg-guard-table"><table>
          <colgroup><col className="c-asset" /><col className="c-leg" /><col className="c-leg" /><col className="c-diff" /><col className="c-status" /><col className="c-auto" /><col className="c-action" /></colgroup>
          <thead><tr>
            <th>{t('Asset')}</th>
            <th>{t('Short leg')}</th>
            <th>{t('Long leg')}</th>
            <th>{t('Value difference')}</th>
            <th>{t('Status')}</th>
            <th>{t('Auto-flatten')}</th>
            <th aria-label={t('Actions')} />
          </tr></thead>
          <tbody>{legGuard.groups.map((group) => {
            const legs = groupLegs(group, positionRows);
            const reason = group.status === 'normal' ? null : legGuardReasonText(group.reason, t);
            return <tr key={group.id} className={`leg-guard-row ${group.status}`}>
              <td><strong>{group.asset}</strong></td>
              <td data-label={t('Short leg')}><LegCell leg={legs.short} asset={group.asset} /></td>
              <td data-label={t('Long leg')}><LegCell leg={legs.long} asset={group.asset} /></td>
              <td className="numeric" data-label={t('Value difference')}>{differenceText(group.differencePct)}</td>
              <td data-label={t('Status')}>
                <div className="leg-guard-status">
                  <span className={`status-tag ${group.status}`}>{t(STATUS_LABEL[group.status])}</span>
                  {reason && <small>{reason}</small>}
                </div>
              </td>
              <td data-label={t('Auto-flatten')}>
                <div className="leg-guard-switch-cell">
                  <label className="preference-switch">
                    <input
                      type="checkbox"
                      checked={group.autoFlattenEnabled}
                      aria-label={t('Auto-flatten {asset}').replace('{asset}', group.asset)}
                      onChange={() => {
                        if (group.autoFlattenEnabled) void onSetAutoFlatten(group, false);
                        else setPending({ kind: 'enable', group });
                      }}
                    />
                    <i />
                  </label>
                  <span className={group.autoFlattenEnabled ? 'on' : ''}>{t(group.autoFlattenEnabled ? 'On' : 'Off')}</span>
                </div>
                {group.autoFlattenEnabled && !live && <small className="leg-guard-hint">{t('Trading is locked; no orders will be placed')}</small>}
              </td>
              <td className="leg-guard-actions">
                <button type="button" className="leg-guard-link" onClick={() => setPending({ kind: 'unbind', group })}>{t('Unbind')}</button>
              </td>
            </tr>;
          })}</tbody>
        </table></div>}
    </div>

    <div className="leg-guard-block">
      <h3>{t('Positions you can bind')} <span>{pairs.length}</span></h3>
      {bindError && <p className="leg-guard-error" role="alert">{t('Could not bind')}: {t(bindError)}</p>}
      {pairs.length === 0
        ? <p className="leg-guard-empty">{t('No unbound opposite positions of the same asset.')}</p>
        : <div className="positions-table table-wrap leg-guard-table"><table>
          <colgroup><col className="c-asset" /><col className="c-leg" /><col className="c-leg" /><col className="c-diff" /><col className="c-status" /><col className="c-auto" /><col className="c-action" /></colgroup>
          <thead><tr>
            <th>{t('Asset')}</th>
            <th>{t('Short leg')}</th>
            <th>{t('Long leg')}</th>
            <th>{t('Value difference')}</th>
            <th colSpan={2} />
            <th aria-label={t('Actions')} />
          </tr></thead>
          <tbody>{pairs.map((pair) => {
            const shortValue = Math.abs(pair.short.value);
            const longValue = Math.abs(pair.long.value);
            const larger = Math.max(shortValue, longValue);
            const difference = larger > 0 ? Math.abs(shortValue - longValue) / larger * 100 : 0;
            return <tr key={`${pair.short.id}:${pair.long.id}`}>
              <td><strong>{pair.asset}</strong></td>
              <td data-label={t('Short leg')}><LegCell asset={pair.asset} leg={{ venue: pair.short.venue, symbol: pair.short.symbol, quantity: quantityText(pair.short.quantity), value: shortValue }} /></td>
              <td data-label={t('Long leg')}><LegCell asset={pair.asset} leg={{ venue: pair.long.venue, symbol: pair.long.symbol, quantity: quantityText(pair.long.quantity), value: longValue }} /></td>
              <td className="numeric" data-label={t('Value difference')}>{differenceText(difference)}</td>
              <td className="leg-guard-spacer" colSpan={2} />
              <td className="leg-guard-actions">
                <button type="button" className="leg-guard-bind" onClick={() => void onBind(pair)}>{t('Bind')}</button>
              </td>
            </tr>;
          })}</tbody>
        </table></div>}
      <p className="leg-guard-footnote">{t('Binding only starts monitoring. It never places or closes orders.')}</p>
    </div>

    {pending?.kind === 'enable' && (() => {
      const legs = groupLegs(pending.group, positionRows);
      return <Modal labelledBy="leg-guard-enable-title" onClose={close}>
        <header>
          <div><p className="eyebrow">{t('Auto-flatten')} · {pending.group.asset}</p><h2 id="leg-guard-enable-title">{t('Turn on auto-flatten?')}</h2></div>
          <button onClick={close} disabled={busy} aria-label={t('Close')}>×</button>
        </header>
        <div className="transfer-confirm-route leg-guard-modal-route">
          <span><small>{t('Short')}</small><strong>{venueName(legs.short.venue)} · {legs.short.quantity}</strong></span>
          <b>↔</b>
          <span><small>{t('Long')}</small><strong>{venueName(legs.long.venue)} · {legs.long.quantity}</strong></span>
        </div>
        <dl className="transfer-confirm-details">
          <div><dt>{t('When')}</dt><dd>{t('This group becomes single-leg')}</dd></div>
          <div><dt>{t('What it does')}</dt><dd>{t('Reduce the remaining leg to match the other (reduce-only)')}</dd></div>
          <div><dt>{t('How')}</dt><dd>{t('Limit order for {wait}s, then market').replace('{wait}', String(settings.makerWaitSeconds))}</dd></div>
          <div><dt>{t('Gives up after')}</dt><dd>{t('{n} orders, then alerts you').replace('{n}', String(settings.maxAttempts))}</dd></div>
          <div><dt>{t('Only while')}</dt><dd>{t('Live trading is unlocked')}</dd></div>
        </dl>
        <p className="transfer-confirm-warning">{t('Once on, the terminal can place real orders for this group without asking you. Turn it on only for positions you are happy to have reduced automatically.')}</p>
        <footer>
          <button className="transfer-cancel" onClick={close} disabled={busy}>{t('Go back')}</button>
          <button className="transfer-confirm" onClick={() => void run(() => onSetAutoFlatten(pending.group, true))} disabled={busy}>{t('Turn on')}</button>
        </footer>
      </Modal>;
    })()}

    {pending?.kind === 'unbind' && <Modal labelledBy="leg-guard-unbind-title" onClose={close}>
      <header>
        <div><p className="eyebrow">{t('Hedge group')} · {pending.group.asset}</p><h2 id="leg-guard-unbind-title">{t('Stop monitoring this group?')}</h2></div>
        <button onClick={close} disabled={busy} aria-label={t('Close')}>×</button>
      </header>
      <p className="leg-guard-modal-text">{t('The positions stay open. The terminal just stops watching them and will not auto-flatten.')}</p>
      <footer>
        <button className="transfer-cancel" onClick={close} disabled={busy}>{t('Go back')}</button>
        <button className="transfer-confirm danger" onClick={() => void run(() => onUnbind(pending.group))} disabled={busy}>{t('Unbind')}</button>
      </footer>
    </Modal>}

    {pending?.kind === 'settings' && <Modal labelledBy="leg-guard-settings-title" onClose={close} wide>
      <header>
        <div><p className="eyebrow">{t('Single-leg protection')}</p><h2 id="leg-guard-settings-title">{t('Protection settings')}</h2></div>
        <button onClick={close} disabled={busy} aria-label={t('Close')}>×</button>
      </header>
      <div className="leg-guard-form">
        <SettingRow
          label={t('Imbalance threshold')}
          help={t('Legs count as imbalanced when their values differ by more than this.')}
          unit="%"
          value={draft.imbalancePct}
          onChange={(value) => setDraft({ ...draft, imbalancePct: value })}
        />
        <SettingRow
          label={t('Grace period')}
          help={t('How long an imbalance must last before it counts as single-leg. Liquidation and ADL skip the wait.')}
          unit={t('sec')}
          value={String(draft.graceSeconds)}
          onChange={(value) => setDraft({ ...draft, graceSeconds: Number(value) })}
        />
        <SettingRow
          label={t('ADL warning rank')}
          help={t('CrossEx ranks ADL risk 1–5 (5 is most likely to be deleveraged). Warn from this rank.')}
          unit="1–5"
          value={String(draft.adlWarnRank)}
          onChange={(value) => setDraft({ ...draft, adlWarnRank: Number(value) })}
        />
        <SettingRow
          label={t('Maker wait')}
          help={t('Auto-flatten first rests a limit order this long, then switches to market.')}
          unit={t('sec')}
          value={String(draft.makerWaitSeconds)}
          onChange={(value) => setDraft({ ...draft, makerWaitSeconds: Number(value) })}
        />
        <SettingRow
          label={t('Maximum attempts')}
          help={t('Auto-flatten stops and alerts you after this many orders.')}
          unit={t('times')}
          value={String(draft.maxAttempts)}
          onChange={(value) => setDraft({ ...draft, maxAttempts: Number(value) })}
        />
      </div>
      {settingsError && <p className="leg-guard-error modal" role="alert">{settingsError}</p>}
      <footer className="leg-guard-modal-footer">
        <button className="leg-guard-link" onClick={() => { setDraft(DEFAULT_LEG_GUARD_SETTINGS); setSettingsError(null); }} disabled={busy}>{t('Restore defaults')}</button>
        <span />
        <button className="transfer-cancel" onClick={close} disabled={busy}>{t('Go back')}</button>
        <button className="transfer-confirm" onClick={() => void saveSettings()} disabled={busy}>{busy ? t('Saving…') : t('Save')}</button>
      </footer>
    </Modal>}
  </section>;
}

function SettingRow({ label, help, unit, value, onChange }: {
  label: string; help: string; unit: string; value: string; onChange: (value: string) => void;
}) {
  return <label className="leg-guard-setting">
    <span className="leg-guard-setting-text"><strong>{label}</strong><small>{help}</small></span>
    <span className="leg-guard-setting-input">
      <input type="number" inputMode="decimal" value={value} onChange={(event) => onChange(event.target.value)} />
      <em>{unit}</em>
    </span>
  </label>;
}

/** Shown above the positions table whenever any hedge group needs attention. */
export function LegGuardAlertBanner({ groups, onOpen }: { groups: readonly HedgeGroup[]; onOpen: () => void }) {
  const { t } = useLanguage();
  const singleLeg = groups.filter((group) => group.status === 'single_leg');
  const warning = groups.filter((group) => group.status === 'warning');
  if (singleLeg.length === 0 && warning.length === 0) return null;
  const critical = singleLeg.length > 0;
  const assets = (critical ? singleLeg : warning).map((group) => group.asset).join(', ');
  return <div className={`leg-guard-banner ${critical ? 'critical' : 'warning'}`} role={critical ? 'alert' : 'status'}>
    <span aria-hidden="true">!</span>
    <p>
      <strong>{t(critical ? 'Single-leg exposure' : 'Hedge warning')}: {assets}</strong>
      {t(critical
        ? 'One leg is missing or much smaller than the other. Related strategies were paused.'
        : 'A hedge group is imbalanced or close to ADL.')}
    </p>
    <button type="button" onClick={onOpen}>{t('View')}</button>
  </div>;
}
