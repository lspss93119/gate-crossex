import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HedgeGroup, LegGuardResponse } from './api.js';
import { LanguageContext } from './i18n.js';
import { LegGuardAlertBanner, LegGuardPanel, legGuardReasonText, legGuardSettingsError } from './leg-guard-panel.js';

const settings = { imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 10, maxAttempts: 3 };

function group(extra: Partial<HedgeGroup> = {}): HedgeGroup {
  return {
    id: 'g1', asset: 'DASH', leftSymbol: 'KRAKEN_FUTURE_DASH_USDT', rightSymbol: 'BINANCE_FUTURE_DASH_USDT',
    leftDirection: 'SHORT', rightDirection: 'LONG', leftTargetQuantity: '50', rightTargetQuantity: '50',
    createdAt: '2026-01-01T00:00:00.000Z', source: 'manual', sourceStrategyId: null, status: 'normal', autoFlattenEnabled: false,
    ...extra,
  };
}

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <LanguageContext.Provider value={{ language: 'en', theme: 'dark', t: (key) => key, setLanguage: vi.fn() }}>{node}</LanguageContext.Provider>,
  );
}

function panel(legGuard: LegGuardResponse, tradingMode: 'live' | 'readonly' = 'readonly'): string {
  return render(<LegGuardPanel
    legGuard={legGuard} positionRows={[]} tradingMode={tradingMode} bindError={null}
    onBind={vi.fn()} onSetAutoFlatten={vi.fn()} onUnbind={vi.fn()} onSaveSettings={vi.fn()}
  />);
}

describe('leg guard panel', () => {
  it('explains empty states and that binding never trades', () => {
    const html = panel({ groups: [], settings, csrfToken: 'x'.repeat(40) });
    expect(html).toContain('No hedge groups yet. Bind a pair from the list below to start monitoring it.');
    expect(html).toContain('No unbound opposite positions of the same asset.');
    expect(html).toContain('Binding only starts monitoring. It never places or closes orders.');
  });

  it('shows the switch state and warns that a locked terminal will not place orders', () => {
    const html = panel({ groups: [group({ autoFlattenEnabled: true })], settings, csrfToken: 'x'.repeat(40) });
    expect(html).toMatch(/<input type="checkbox"[^>]*checked=""/);
    expect(html).toContain('Trading is locked; no orders will be placed');
    expect(panel({ groups: [group({ autoFlattenEnabled: true })], settings, csrfToken: 'x'.repeat(40) }, 'live')).not.toContain('Trading is locked');
  });

  it('only shows the alert banner when a group needs attention', () => {
    expect(render(<LegGuardAlertBanner groups={[group()]} onOpen={vi.fn()} />)).toBe('');
    const html = render(<LegGuardAlertBanner groups={[group(), group({ id: 'g2', asset: 'FIGHT', status: 'single_leg' })]} onOpen={vi.fn()} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('FIGHT');
  });

  it('turns backend reasons into readable text', () => {
    const t = (key: string) => key;
    expect(legGuardReasonText('CrossEx order attribute LIQ', t)).toBe('A leg was liquidated');
    expect(legGuardReasonText('ADL rank 5', t)).toBe('ADL rank is 5; this leg may be auto-deleveraged');
    expect(legGuardReasonText(null, t)).toBeNull();
  });

  it('validates every setting with a specific message', () => {
    expect(legGuardSettingsError(settings)).toBeNull();
    expect(legGuardSettingsError({ ...settings, imbalancePct: '0' })).toMatch(/Imbalance/);
    expect(legGuardSettingsError({ ...settings, graceSeconds: 1.5 })).toMatch(/Grace/);
    expect(legGuardSettingsError({ ...settings, adlWarnRank: 6 })).toMatch(/ADL/);
    expect(legGuardSettingsError({ ...settings, maxAttempts: 0 })).toMatch(/attempts/);
  });
});
