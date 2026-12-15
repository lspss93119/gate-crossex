import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { loadConfig } from './config.js';
import { openDatabase } from './database.js';
import { AWAITING_CONFIRMATION, UNCONFIRMED_SINGLE_LEG, LegGuardService, evaluateLegGuard, type LegGuardOrderRuntime } from './leg-guard.js';
import type { PortfolioFuturesPosition } from '@gate-crossex/shared-types';
import { TradingSession } from './trading-session.js';

const cleanups: Array<() => void> = [];
const LEFT = 'BINANCE_FUTURE_BTC_USDT';
const RIGHT = 'OKX_FUTURE_BTC_USDT';

function position(symbol: string, direction: 'LONG' | 'SHORT' | 'NONE', quantity: string, value = quantity, adl: string | null = null): PortfolioFuturesPosition {
  return {
    positionId: `${symbol}-position`, symbol, positionSide: direction, initialMargin: '0', maintenanceMargin: '0',
    quantity, value, unrealizedPnl: '0', unrealizedPnlRate: '0', entryPrice: '100', markPrice: '100', leverage: '1',
    maxLeverage: '20', riskLimit: '0', fee: '0', fundingFee: '0', fundingTime: '0', createdAt: new Date(0).toISOString(),
    updatedAt: new Date().toISOString(), realizedPnl: '0', crossExAdlRank: adl, exchangeAdlRank: null,
  };
}

function instrument(database: Database.Database, symbol: string, lot = '0.1', minimum = '0.1'): void {
  database.prepare(`INSERT OR REPLACE INTO crossex_instruments
    (symbol, exchange_type, business_type, state, min_size, min_notional, lot_size, tick_size, max_num_orders, max_market_size, max_limit_size, contract_size, liquidation_fee, default_leverage, delist_time, fetched_at)
    VALUES (?, ?, 'FUTURE', 'TRADING', ?, NULL, ?, '0.1', '100', NULL, NULL, NULL, NULL, '20', '', ?)`).run(symbol, symbol.split('_')[0], minimum, lot, new Date().toISOString());
}

function createService(options: ConstructorParameters<typeof LegGuardService>[1] = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gate-crossex-leg-guard-'));
  const config = loadConfig({ GCT_DATA_DIR: directory, GCT_MIGRATIONS_DIR: resolve(process.cwd(), '../../migrations') });
  const database = openDatabase(config.databasePath, config.migrationsDir);
  instrument(database, LEFT); instrument(database, RIGHT);
  const service = new LegGuardService(database, options);
  cleanups.push(() => { database.close(); rmSync(directory, { recursive: true, force: true }); });
  return service;
}

function databaseOf(service: LegGuardService): Database.Database {
  return (service as unknown as { database: Database.Database }).database;
}

function bind(service: LegGuardService, leftSymbol = LEFT, rightSymbol = RIGHT, leftTarget = '1', rightTarget = '1') {
  return service.bindGroup({ asset: 'BTC', leftSymbol, rightSymbol, leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: leftTarget, rightTargetQuantity: rightTarget });
}

function liveService(options: ConstructorParameters<typeof LegGuardService>[1] = {}) {
  const session = options.tradingSession ?? new TradingSession();
  session.set('live');
  const service = createService({ ...options, tradingSession: session });
  service.setStreamStatus('live');
  return { service, session };
}

afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

describe('leg guard detection', () => {
  it('does not let a LIQ event for group A contaminate group B', () => {
    const createOrder = vi.fn(async () => ({ id: 'never', state: 'FILLED', executedQuantity: '0.1' }));
    const { service } = liveService({ runtime: { createOrder } });
    const groupA = bind(service);
    const groupB = bind(service, 'BYBIT_FUTURE_BTC_USDT', 'LIGHTER_FUTURE_BTC_USDC');
    const positions = [position(groupA.leftSymbol, 'LONG', '0'), position(groupA.rightSymbol, 'SHORT', '1'), position(groupB.leftSymbol, 'LONG', '1'), position(groupB.rightSymbol, 'SHORT', '1')];
    service.reconcile(positions, 'rest');
    service.ingestEvent({ channel: 'order', payload: { order_id: 'external-a', symbol: groupA.leftSymbol, attribute: 'LIQ', state: 'FILLED', executed_qty: '1' } }, positions);
    expect(service.getGroup(groupA.id).status).toBe('single_leg');
    expect(service.getGroup(groupB.id).status).toBe('normal');
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('treats an external order push followed by usertrades as external, but ignores a local order', () => {
    const alerts: string[] = [];
    let clock = 1_000;
    const { service } = liveService({ now: () => clock, onLegAlert: (event) => alerts.push(event.reason ?? '') });
    const group = bind(service);
    const balanced = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    service.ingestEvent({ channel: 'order', payload: { order_id: 'external', symbol: group.leftSymbol, attribute: 'REDUCE', state: 'FILLED', executed_qty: '0.2' } }, balanced);
    service.ingestEvent({ channel: 'usertrades', payload: { order_id: 'external', symbol: group.leftSymbol, side: 'SELL', qty: '0.2', price: '100', transaction_id: 't', create_time: '1' } }, [position(group.leftSymbol, 'LONG', '0.8'), position(group.rightSymbol, 'SHORT', '1')], { source: 'websocket', snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile([position(group.leftSymbol, 'LONG', '0.8'), position(group.rightSymbol, 'SHORT', '1')], 'rest', { snapshotAt: 2_000 });
    expect(service.getGroup(group.id).status).toBe('single_leg');
    expect(alerts.filter((reason) => reason.includes('REDUCE') || reason.includes('External')).length).toBe(1);

    const local = createService({ onLegAlert: (event) => alerts.push(event.reason ?? '') });
    local.setStreamStatus('live');
    const localGroup = bind(local);
    databaseOf(local).prepare(`INSERT INTO execution_orders (id, remote_order_id, client_order_id, environment, symbol, venue, side, order_type, time_in_force, quantity, price, reduce_only, state, executed_quantity, executed_average_price, strategy_id, strategy_leg, strategy_clip, created_at, updated_at) VALUES ('local-row', 'local-order', 'local-client', 'live', ?, 'BINANCE', 'SELL', 'LIMIT', 'POC', '0.2', '100', 1, 'NEW', '0', NULL, NULL, NULL, NULL, ?, ?)`)
      .run(localGroup.leftSymbol, new Date().toISOString(), new Date().toISOString());
    const localBalanced = [position(localGroup.leftSymbol, 'LONG', '1'), position(localGroup.rightSymbol, 'SHORT', '1')];
    local.reconcile(localBalanced, 'rest');
    local.ingestEvent({ channel: 'order', payload: { order_id: 'local-order', symbol: localGroup.leftSymbol, attribute: 'REDUCE', state: 'FILLED', executed_qty: '0.2' } }, localBalanced);
    local.ingestEvent({ channel: 'usertrades', payload: { order_id: 'local-order', symbol: localGroup.leftSymbol, side: 'SELL', qty: '0.2', price: '100', transaction_id: 'local-t', create_time: '1' } }, localBalanced);
    expect(local.getGroup(localGroup.id).status).toBe('normal');
  });

  it('never lets a pending local order on the same side mask an exchange liquidation', () => {
    const { service } = liveService();
    const group = bind(service);
    databaseOf(service).prepare(`INSERT INTO execution_orders
      (id, remote_order_id, client_order_id, environment, symbol, venue, side, order_type, time_in_force,
       quantity, price, reduce_only, state, executed_quantity, executed_average_price, strategy_id,
       strategy_leg, strategy_clip, created_at, updated_at)
      VALUES ('pending-same-side', NULL, 'local-client-2', 'live', ?, 'BINANCE', 'SELL', 'LIMIT', 'POC',
       '5', '100', 1, 'PENDING_SUBMIT', '0', NULL, NULL, NULL, NULL, ?, ?)`).run(
      group.leftSymbol, new Date().toISOString(), new Date().toISOString(),
    );
    const liquidated = [position(group.leftSymbol, 'LONG', '0'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balancedPair(), 'rest');
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'exchange-liq', symbol: group.leftSymbol, side: 'SELL', attribute: 'LIQ', state: 'FILLED', executed_qty: '1' },
    }, liquidated, { source: 'websocket', completeSnapshot: true });
    expect(service.getGroup(group.id).status).toBe('single_leg');
  });

  it('does not treat a local order that already has an exchange id as the source of a different fill', () => {
    let clock = 1_000;
    const { service } = liveService({ now: () => clock });
    const group = bind(service);
    databaseOf(service).prepare(`INSERT INTO execution_orders
      (id, remote_order_id, client_order_id, environment, symbol, venue, side, order_type, time_in_force,
       quantity, price, reduce_only, state, executed_quantity, executed_average_price, strategy_id,
       strategy_leg, strategy_clip, created_at, updated_at)
      VALUES ('acked-local', 'known-remote', 'local-client-3', 'live', ?, 'BINANCE', 'SELL', 'LIMIT', 'POC',
       '5', '100', 1, 'OPEN', '0', NULL, NULL, NULL, NULL, ?, ?)`).run(
      group.leftSymbol, new Date().toISOString(), new Date().toISOString(),
    );
    const reduced = [position(group.leftSymbol, 'LONG', '0.5'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balancedPair(), 'rest', { snapshotAt: 900 });
    service.ingestEvent({
      channel: 'usertrades',
      payload: { order_id: 'someone-else', symbol: group.leftSymbol, side: 'SELL', qty: '0.5', price: '100', reduce_only: true },
    }, reduced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile(reduced, 'rest', { snapshotAt: 2_000 });
    expect(service.getGroup(group.id).status).toBe('single_leg');
  });

  it('does not let an unmatched pending-submit fill latch, but detects a different external fill', () => {
    let clock = 1_000;
    const { service } = liveService({ now: () => clock });
    const group = bind(service);
    databaseOf(service).prepare(`INSERT INTO execution_orders
      (id, remote_order_id, client_order_id, environment, symbol, venue, side, order_type, time_in_force,
       quantity, price, reduce_only, state, executed_quantity, executed_average_price, strategy_id,
       strategy_leg, strategy_clip, created_at, updated_at)
      VALUES ('pending-local', NULL, 'local-client', 'live', ?, 'BINANCE', 'SELL', 'LIMIT', 'POC',
       '0.2', '100', 1, 'PENDING_SUBMIT', '0', NULL, NULL, NULL, NULL, ?, ?)`).run(
      group.leftSymbol, new Date().toISOString(), new Date().toISOString(),
    );
    const balanced = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    service.ingestEvent({
      channel: 'usertrades',
      payload: { order_id: 'remote-before-ack', symbol: group.leftSymbol, side: 'SELL', qty: '0.2', price: '100' },
    }, balanced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile(balanced, 'rest', { snapshotAt: 2_000 });
    expect(service.getGroup(group.id).status).not.toBe('single_leg');

    clock = 1_000;
    const external = liveService({ now: () => clock }).service;
    const externalGroup = bind(external);
    databaseOf(external).prepare(`INSERT INTO execution_orders
      (id, remote_order_id, client_order_id, environment, symbol, venue, side, order_type, time_in_force,
       quantity, price, reduce_only, state, executed_quantity, executed_average_price, strategy_id,
       strategy_leg, strategy_clip, created_at, updated_at)
      VALUES ('pending-local-2', NULL, 'local-client-2', 'live', ?, 'BINANCE', 'SELL', 'LIMIT', 'POC',
       '0.2', '100', 1, 'PENDING_SUBMIT', '0', NULL, NULL, NULL, NULL, ?, ?)`).run(
      externalGroup.leftSymbol, new Date().toISOString(), new Date().toISOString(),
    );
    external.reconcile(balanced, 'rest', { snapshotAt: 900 });
    const reduced = [position(externalGroup.leftSymbol, 'LONG', '0.8'), position(externalGroup.rightSymbol, 'SHORT', '1')];
    external.ingestEvent({
      channel: 'usertrades',
      payload: { order_id: 'different-external', symbol: externalGroup.leftSymbol, side: 'SELL', qty: '0.2', price: '100' },
    }, reduced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    external.reconcile(reduced, 'rest', { snapshotAt: 2_000 });
    expect(external.getGroup(externalGroup.id).status).toBe('single_leg');
  });

  it('waits for REST before escalating a small REDUCE fill and only warns below threshold', () => {
    const pauses: string[] = [];
    let clock = 1_000;
    const { service } = liveService({ now: () => clock, onStrategyPause: async (id) => { pauses.push(id); } });
    const group = bind(service);
    const slightlyImbalanced = [position(group.leftSymbol, 'LONG', '0.97'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balancedPair(), 'rest', { snapshotAt: 900 });
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'external-reduce', symbol: group.leftSymbol, side: 'SELL', attribute: 'REDUCE', state: 'FILLED', executed_qty: '0.03' },
    }, slightlyImbalanced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    expect(service.getGroup(group.id).status).not.toBe('single_leg');
    clock = 2_000;
    service.reconcile(slightlyImbalanced, 'rest', { snapshotAt: 2_000 });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: 'CrossEx order attribute REDUCE' });
    expect(pauses).toHaveLength(0);
  });

  it('keeps an external reduction pending across stale and lagging REST snapshots', () => {
    let clock = 1_000;
    let confirmations = 0;
    const { service } = liveService({ now: () => clock, onConfirmationNeeded: () => { confirmations += 1; } });
    const group = bind(service);
    const balanced = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    const reduced = [position(group.leftSymbol, 'LONG', '0.8'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    service.ingestEvent({
      channel: 'usertrades',
      payload: { order_id: 'lagging-external', symbol: group.leftSymbol, side: 'SELL', qty: '0.2', price: '100' },
    }, reduced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    expect(service.currentGroups()[0]?.status).toBe('warning');

    clock = 1_500;
    service.reconcile(balanced, 'rest', { snapshotAt: 1_000 });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: AWAITING_CONFIRMATION });
    clock = 2_000;
    service.reconcile(balanced, 'rest', { snapshotAt: 1_500 });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: AWAITING_CONFIRMATION });
    expect(confirmations).toBeGreaterThan(1);

    clock = 3_000;
    service.reconcile(reduced, 'rest', { snapshotAt: 3_000 });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'External reduction fill not created by this terminal' });
  });

  it('does not let a pending external event hide a single leg the normal rules already confirm', () => {
    let clock = 1_000;
    const { service } = liveService({ now: () => clock });
    const group = bind(service);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    const balanced = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    const missing = [position(group.leftSymbol, 'LONG', '0'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    // The position push arrives first, so the stored pre-event quantity is already 0.
    service.ingestEvent({ channel: 'position', payload: { symbol: group.leftSymbol } }, missing,
      { source: 'websocket', completeSnapshot: true, snapshotAt: 950 });
    service.ingestEvent({
      channel: 'usertrades',
      payload: { order_id: 'adl-after-push', symbol: group.leftSymbol, side: 'SELL', qty: '1', price: '100' },
    }, missing, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile(missing, 'rest', { snapshotAt: 2_000 });
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
  });

  it('sends no flatten order once the private stream drops after the flatten was queued', async () => {
    const audit: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '0.5' }));
    const holder: { service?: LegGuardService } = {};
    const { service } = liveService({
      runtime: { createOrder },
      onAudit: (event) => audit.push(event),
      // The stream drops while the flatten re-reads positions.
      refreshPositions: async () => { holder.service?.setStreamStatus('disconnected'); return [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')]; },
    });
    holder.service = service;
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_data_unavailable'));
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('retries a flatten held back by a dropped stream once the stream is live again', async () => {
    const createOrder = vi.fn(async (raw: unknown) => ({ id: 'retry-flatten', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }));
    let flattened = false;
    const { service } = liveService({
      runtime: { createOrder: async (raw: unknown) => { flattened = true; return createOrder(raw); } },
      refreshPositions: async () => [position(LEFT, 'LONG', flattened ? '0.5' : '1'), position(RIGHT, 'SHORT', '0.5')],
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.setStreamStatus('disconnected');
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createOrder).not.toHaveBeenCalled();
    service.setStreamStatus('live');
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(createOrder.mock.calls[0]![0]).toMatchObject({ symbol: LEFT, side: 'SELL', quantity: '0.5', reduceOnly: true });
  });

  it('retries a flatten held back while locked once live mode is unlocked, from a fresh snapshot', async () => {
    const createOrder = vi.fn(async (raw: unknown) => ({ id: 'unlock-flatten', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }));
    let flattened = false;
    const holder: { service?: LegGuardService } = {};
    const singleLeg = () => [position(LEFT, 'LONG', flattened ? '0.5' : '1'), position(RIGHT, 'SHORT', '0.5')];
    const { service, session } = liveService({
      runtime: { createOrder: async (raw: unknown) => { flattened = true; return createOrder(raw); } },
      refreshPositions: async () => singleLeg(),
      // The app answers a confirmation request with a REST refresh.
      onConfirmationNeeded: () => { queueMicrotask(() => holder.service?.reconcile(singleLeg(), 'rest')); },
    });
    holder.service = service;
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    session.set('readonly');
    service.reconcile(singleLeg(), 'rest');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createOrder).not.toHaveBeenCalled();
    session.set('live');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(createOrder.mock.calls[0]![0]).toMatchObject({ symbol: LEFT, side: 'SELL', quantity: '0.5', reduceOnly: true });
  });

  it('gives the opening bypass only to the group its own strategy created', () => {
    const { service } = liveService({
      strategyRecords: () => [{
        id: 'OTHER-PAIR', status: 'RUNNING', kind: 'position', updatedAt: new Date().toISOString(),
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
      }],
    });
    bind(service); // manual group on the same symbols, not created by OTHER-PAIR
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
  });

  it('re-judges an external reduction confirmed during a deliberate close once the close ends', () => {
    let clock = 1_000;
    let closing = true;
    const { service } = liveService({
      now: () => clock,
      strategyRecords: () => closing ? [{ id: 'CLOSE-1', status: 'RUNNING', updatedAt: new Date().toISOString(), config: { closePlan: { targets: [{ symbol: LEFT }] } } }] : [],
    });
    bind(service);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    const before = [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')];
    const after = [position(LEFT, 'LONG', '0.5'), position(RIGHT, 'SHORT', '1')];
    service.reconcile(before, 'rest', { snapshotAt: 900 });
    service.ingestEvent({ channel: 'order', payload: { order_id: 'adl-close', symbol: LEFT, attribute: 'ADL', state: 'FILLED', executed_qty: '0.5' } },
      after, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile(after, 'rest', { snapshotAt: 2_000 });
    expect(service.currentGroups()[0]?.status).toBe('warning');
    clock = 120_000; // well past the 60 s confirmation window
    closing = false;
    service.reconcile(after, 'rest', { snapshotAt: 120_000 });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'CrossEx order attribute ADL' });
  });

  it('stops treating an opening pair as filling once it has made no progress for five minutes', () => {
    const { service } = liveService({
      strategyRecords: () => [{
        id: 'PAIR-STUCK', status: 'RUNNING', kind: 'position', updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
      }],
    });
    bind(service);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
  });

  it('keeps LIQ evidence that arrives before a complete snapshot and applies it afterwards', () => {
    let confirmations = 0;
    const { service } = liveService({ onConfirmationNeeded: () => { confirmations += 1; } });
    bind(service);
    const afterLiq = [position(LEFT, 'LONG', '0'), position(RIGHT, 'SHORT', '1')];
    service.ingestEvent({ channel: 'order', payload: { order_id: 'early-liq', symbol: LEFT, attribute: 'LIQ', state: 'FILLED', executed_qty: '1' } },
      afterLiq, { source: 'websocket', completeSnapshot: false });
    expect(confirmations).toBeGreaterThan(0);
    service.reconcile(afterLiq, 'rest', { completeSnapshot: true });
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'CrossEx order attribute LIQ' });
  });

  it('does not end a flatten run on a filled order until REST shows it, and sends nothing more', async () => {
    const audit: string[] = [];
    const createOrder = vi.fn(async (raw: unknown) => ({ id: `filled-${createOrder.mock.calls.length}`, state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }));
    const { service } = liveService({
      runtime: { createOrder },
      onAudit: (event) => audit.push(event),
      // REST keeps returning the pre-fill positions.
      refreshPositions: async () => [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')],
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 3 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_order_unresolved'), { timeout: 8_000 });
    service.setAutoFlatten(group.id, true);
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(createOrder).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('expires an unconfirmed external reduction after sixty seconds without flattening', () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const audit: string[] = [];
      const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '1' }));
      const { service } = liveService({ now: () => clock, runtime: { createOrder }, onAudit: (event) => audit.push(event) });
      const group = bind(service);
      service.setAutoFlatten(group.id, true);
      const balanced = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
      const reduced = [position(group.leftSymbol, 'LONG', '0.8'), position(group.rightSymbol, 'SHORT', '1')];
      service.reconcile(balanced, 'rest', { snapshotAt: 900 });
      service.ingestEvent({
        channel: 'usertrades',
        payload: { order_id: 'timeout-external', symbol: group.leftSymbol, side: 'SELL', qty: '0.2', price: '100' },
      }, reduced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
      clock = 61_000;
      vi.advanceTimersByTime(60_000);
      // Only push data shows the reduction, so it stays a warning; the expiry is audited and nothing is sent.
      expect(service.currentGroups()[0]?.status).toBe('warning');
      expect(audit).toContain('leg_guard_external_unconfirmed');
      expect(createOrder).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a real single leg outrank a high ADL warning', () => {
    const result = evaluateLegGuard({
      group: { leftDirection: 'LONG', rightDirection: 'SHORT' },
      left: { symbol: 'L', direction: 'LONG', quantity: '1', notional: '100', crossExAdlRank: '5' },
      right: { symbol: 'R', direction: 'SHORT', quantity: '0', notional: '0', crossExAdlRank: '5' },
      now: 31_000, mismatchSince: 0, imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, streamHealthy: true, source: 'rest', completeSnapshot: true,
    });
    expect(result.status).toBe('single_leg');
  });

  it('keeps an ordinary missing leg in grace before escalating to single_leg', () => {
    const input = {
      group: { leftDirection: 'LONG' as const, rightDirection: 'SHORT' as const },
      left: { symbol: 'L', direction: 'LONG' as const, quantity: '1', notional: '100' },
      right: { symbol: 'R', direction: 'SHORT' as const, quantity: '0', notional: '0' },
      imbalancePct: '5',
      graceSeconds: 30,
      adlWarnRank: 4,
      streamHealthy: true,
      source: 'websocket' as const,
      completeSnapshot: true,
    };
    const warning = evaluateLegGuard({ ...input, now: 1_000, mismatchSince: null });
    expect(warning.status).toBe('warning');
    expect(warning.reason).toBe('Single leg within grace period');
    const pushOnly = evaluateLegGuard({ ...input, now: 31_001, mismatchSince: 1_000 });
    expect(pushOnly).toMatchObject({ status: 'warning', reason: AWAITING_CONFIRMATION, mismatchSince: 1_000 });
    const escalated = evaluateLegGuard({ ...input, source: 'rest', now: 31_001, mismatchSince: 1_000 });
    expect(escalated.status).toBe('single_leg');
    expect(escalated.reason).toBe('Single leg position missing');
  });

  it('never escalates a leg that only the push reported as zero, and asks REST to confirm', () => {
    let clock = 0;
    let confirmations = 0;
    const { service } = liveService({ now: () => clock, onConfirmationNeeded: () => { confirmations += 1; } });
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    const group = bind(service);
    const both = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    const pushMissing = [position(group.leftSymbol, 'LONG', '1')];
    service.reconcile(both, 'rest');
    service.reconcile(pushMissing, 'websocket'); clock = 31_000;
    service.reconcile(pushMissing, 'websocket'); clock = 32_000;
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: AWAITING_CONFIRMATION });
    expect(confirmations).toBe(2); // one request per 10 s while the push keeps disagreeing
    service.reconcile(both, 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'normal', reason: null });
    clock = 40_000; service.reconcile(pushMissing, 'websocket');
    clock = 40_000 + 30_000 + 120_000; service.reconcile(pushMissing, 'websocket');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: UNCONFIRMED_SINGLE_LEG });
    service.reconcile(both, 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'normal' });
    service.reconcile(pushMissing, 'websocket'); clock += 31_000;
    service.reconcile(pushMissing, 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'Single leg position missing' });
  });

  it('returns unavailable for a non-live, stale, or incomplete snapshot', () => {
    const base = { group: { leftDirection: 'LONG' as const, rightDirection: 'SHORT' as const }, left: { symbol: 'L', direction: 'LONG' as const, quantity: '1', notional: '100' }, right: null, now: 200_000, mismatchSince: null, imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4 };
    expect(evaluateLegGuard({ ...base, streamHealthy: false, source: 'websocket', completeSnapshot: true, snapshotAt: 200_000 }).dataAvailable).toBe(false);
    expect(evaluateLegGuard({ ...base, streamHealthy: true, source: 'rest', completeSnapshot: true, snapshotAt: 0 }).dataAvailable).toBe(false);
    expect(evaluateLegGuard({ ...base, streamHealthy: true, source: 'rest', completeSnapshot: false, snapshotAt: 200_000 }).dataAvailable).toBe(false);
  });

  it('recognizes signed quantity direction when positionSide is NONE', () => {
    const { service } = liveService();
    const group = bind(service);
    service.reconcile([position(group.leftSymbol, 'NONE', '1'), position(group.rightSymbol, 'NONE', '-1')], 'rest');
    expect(service.getGroup(group.id).status).toBe('normal');
  });

  it('does not alert repeatedly while single_leg remains', () => {
    const alerts: string[] = [];
    const { service } = liveService({ onLegAlert: (event) => alerts.push(event.reason ?? '') });
    const group = bind(service); const positions = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0')];
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile(positions, 'rest'); service.reconcile(positions, 'rest');
    expect(alerts).toHaveLength(1);
  });

  it('returns the latest reason and difference when groups are listed for display', () => {
    const { service } = liveService();
    const group = bind(service);
    service.reconcile([position(group.leftSymbol, 'LONG', '1', '100', '5'), position(group.rightSymbol, 'SHORT', '1', '100')], 'rest');
    const [current] = service.currentGroups();
    expect(current).toMatchObject({ status: 'warning', reason: 'ADL rank 5', differencePct: '0' });
  });

  it('asks the exchange to confirm when grace ends even if no new data arrives', () => {
    vi.useFakeTimers();
    try {
      let confirmations = 0;
      const { service } = liveService({ now: () => Date.now(), onConfirmationNeeded: () => { confirmations += 1; } });
      service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
      const group = bind(service);
      service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest');
      expect(service.currentGroups()[0]?.status).toBe('warning');
      expect(confirmations).toBe(0);
      vi.advanceTimersByTime(30_600);
      expect(confirmations).toBe(1);
      service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest');
      expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'Single leg position missing' });
      vi.advanceTimersByTime(15_100);
      expect(confirmations).toBe(2); // a confirmed single leg keeps asking, so a quiet recovery is noticed
      service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')], 'rest');
      expect(service.currentGroups()[0]?.status).toBe('normal');
      vi.advanceTimersByTime(60_000);
      expect(confirmations).toBe(2);
      service.unbindGroup(group.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a REST-confirmed single leg when a later push only awaits confirmation, alerting once', () => {
    let clock = 0;
    const alerts: string[] = [];
    const { service } = liveService({ now: () => clock, onLegAlert: (event) => alerts.push(event.status) });
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    const group = bind(service);
    const missing = [position(group.leftSymbol, 'LONG', '1')];
    service.reconcile(missing, 'rest'); clock = 31_000;
    service.reconcile(missing, 'rest');
    service.reconcile(missing, 'websocket');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'Single leg position missing' });
    expect(alerts.filter((status) => status === 'single_leg')).toHaveLength(1);
    service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')], 'rest');
    expect(service.currentGroups()[0]?.status).toBe('normal');
    service.unbindGroup(group.id);
  });

  it('clears the single-leg latch once legs rebalance under an ADL warning', () => {
    let clock = 0;
    const alerts: string[] = [];
    const { service } = liveService({ now: () => clock, onLegAlert: (event) => alerts.push(event.status) });
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    const group = bind(service);
    service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest'); clock = 31_000;
    service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest');
    service.reconcile([position(group.leftSymbol, 'LONG', '1', '1', '5'), position(group.rightSymbol, 'SHORT', '1')], 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: 'ADL rank 5' });
    clock = 40_000;
    service.reconcile([position(group.leftSymbol, 'LONG', '1', '1', '5')], 'websocket');
    expect(service.currentGroups()[0]?.status).toBe('warning');
    expect(alerts.filter((status) => status === 'single_leg')).toHaveLength(1);
    service.unbindGroup(group.id);
  });

  it('re-checks immediately with the new grace period after settings change', () => {
    vi.useFakeTimers();
    try {
      let confirmations = 0;
      const { service } = liveService({ now: () => Date.now(), onConfirmationNeeded: () => { confirmations += 1; } });
      service.updateSettings({ imbalancePct: '5', graceSeconds: 300, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
      const group = bind(service);
      service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest');
      service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
      vi.advanceTimersByTime(10);
      expect(confirmations).toBe(1);
      service.unbindGroup(group.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a LIQ single leg when a later push shows the leg missing within grace', () => {
    let clock = 0;
    const alerts: string[] = [];
    const { service } = liveService({ now: () => clock, onLegAlert: (event) => alerts.push(event.status) });
    const group = bind(service);
    const both = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(both, 'rest');
    service.ingestEvent({ channel: 'order', payload: { order_id: 'liq-1', symbol: group.rightSymbol, attribute: 'LIQ', state: 'FILLED' } }, [position(group.leftSymbol, 'LONG', '1')]);
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
    clock = 1_000;
    service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'websocket');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
    expect(alerts.filter((status) => status === 'single_leg')).toHaveLength(1);
    service.unbindGroup(group.id);
  });

  it('only lets a balanced REST snapshot clear a LIQ single leg', () => {
    const { service } = liveService();
    const group = bind(service);
    const both = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '1')];
    service.reconcile(both, 'rest');
    service.ingestEvent({ channel: 'order', payload: { order_id: 'liq-2', symbol: group.rightSymbol, attribute: 'LIQ', state: 'FILLED' } }, both);
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
    service.reconcile(both, 'websocket');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
    service.reconcile(both, 'rest');
    expect(service.currentGroups()[0]?.status).toBe('normal');
    service.unbindGroup(group.id);
  });

  it('keeps re-checking a single leg while the stream is down', () => {
    vi.useFakeTimers();
    try {
      let confirmations = 0;
      const { service } = liveService({ now: () => Date.now(), onConfirmationNeeded: () => { confirmations += 1; } });
      service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
      const group = bind(service);
      service.reconcile([position(group.leftSymbol, 'LONG', '1')], 'rest');
      expect(service.currentGroups()[0]?.status).toBe('single_leg');
      service.setStreamStatus('disconnected');
      vi.advanceTimersByTime(15_100);
      vi.advanceTimersByTime(15_100);
      expect(confirmations).toBe(2);
      service.unbindGroup(group.id);
      vi.advanceTimersByTime(60_000);
      expect(confirmations).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells clients when a group is unbound so they drop their copy', () => {
    const { service } = liveService();
    const removed: string[] = [];
    service.subscribeRemoved((id) => removed.push(id));
    const group = bind(service);
    service.unbindGroup(group.id);
    expect(removed).toEqual([group.id]);
    expect(service.currentGroups()).toEqual([]);
  });

  it('does not evaluate a disconnected websocket snapshot but evaluates a complete REST snapshot', () => {
    const alerts: string[] = [];
    const { service } = liveService({ onLegAlert: (event) => alerts.push(event.reason ?? '') });
    const group = bind(service);
    const missing = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0')];
    service.setStreamStatus('disconnected');
    service.reconcile(missing, 'websocket');
    expect(service.getGroup(group.id).status).toBe('normal');
    expect(alerts).toHaveLength(0);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile(missing, 'rest');
    expect(service.getGroup(group.id).status).toBe('single_leg');
    expect(alerts).toHaveLength(1);
  });
});

describe('leg guard automatic flattening', () => {
  it('immediately flattens the remaining Gate leg after a filled Hyperliquid LIQ', async () => {
    const calls: unknown[] = [];
    const createOrder = vi.fn(async (raw: unknown) => {
      calls.push(raw);
      return { id: 'liq-flatten', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity };
    });
    const alerts: Array<{ reason: string | null; leftQuantity: string; rightQuantity: string }> = [];
    const marketData = vi.fn(() => ({ bestBid: '99', bestAsk: '101', markPrice: '100' }));
    const hyperliquid = 'HYPERLIQUID_FUTURE_BTC_USDC';
    const gate = 'GATE_FUTURE_BTC_USDT';
    const { service } = liveService({
      runtime: { createOrder },
      marketData,
      onLegAlert: (event) => alerts.push(event),
      // After the flatten fill, a fresh REST snapshot shows the Gate leg gone (required before the run ends).
      refreshPositions: async () => calls.length > 0 ? [] : [position(gate, 'SHORT', '1')],
    });
    instrument(databaseOf(service), hyperliquid);
    instrument(databaseOf(service), gate);
    const group = bind(service, hyperliquid, gate);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(hyperliquid, 'LONG', '1'), position(gate, 'SHORT', '1')], 'rest');
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'hl-liq', symbol: hyperliquid, attribute: 'LIQ', state: 'FILLED', executed_qty: '1' },
    }, [position(gate, 'SHORT', '1')], { source: 'websocket', completeSnapshot: true });
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(calls[0]).toMatchObject({
      symbol: gate,
      side: 'BUY',
      quantity: '1',
      reduceOnly: true,
      positionSide: 'SHORT',
      price: '99',
    });
    expect(alerts.at(-1)).toMatchObject({
      reason: 'CrossEx order attribute LIQ',
      leftQuantity: '0',
      rightQuantity: '1',
    });
    expect(marketData).toHaveBeenCalledWith(gate);
  });

  it('alerts without an order when an immediate LIQ arrives with auto flatten disabled', async () => {
    const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '1' }));
    const alerts: Array<{ reason: string | null; leftQuantity: string; rightQuantity: string }> = [];
    const { service } = liveService({
      runtime: { createOrder },
      onLegAlert: (event) => alerts.push(event),
    });
    const group = bind(service);
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')], 'rest');
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'liq-disabled', symbol: LEFT, attribute: 'LIQ', state: 'FILLED', executed_qty: '1' },
    }, [position(RIGHT, 'SHORT', '1')], { source: 'websocket', completeSnapshot: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createOrder).not.toHaveBeenCalled();
    expect(alerts.at(-1)).toMatchObject({
      reason: 'CrossEx order attribute LIQ',
      leftQuantity: '0',
      rightQuantity: '1',
    });
    expect(service.getGroup(group.id).status).toBe('single_leg');
  });

  it('immediately flattens only the ratio difference after a partial ADL reduction', async () => {
    const createOrder = vi.fn(async (raw: unknown) => ({
      id: 'adl-flatten',
      state: 'FILLED',
      executedQuantity: (raw as { quantity: string }).quantity,
    }));
    let clock = 1_000;
    const { service } = liveService({ now: () => clock, runtime: { createOrder } });
    const group = bind(service, LEFT, RIGHT, '1', '2');
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 30, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '2')], 'rest', { snapshotAt: 900 });
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'adl-partial', symbol: LEFT, attribute: 'ADL', state: 'PARTIALLY_FILLED', executed_qty: '0.5' },
    }, [position(LEFT, 'LONG', '0.5'), position(RIGHT, 'SHORT', '2')], { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    clock = 2_000;
    service.reconcile([position(LEFT, 'LONG', '0.5'), position(RIGHT, 'SHORT', '2')], 'rest', { snapshotAt: 2_000 });
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(createOrder.mock.calls[0]?.[0]).toMatchObject({
      symbol: RIGHT,
      side: 'BUY',
      quantity: '1',
      reduceOnly: true,
    });
  });

  it('does not create an order for a direction mismatch', async () => {
    const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '1' }));
    const { service } = liveService({ runtime: { createOrder } });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(LEFT, 'SHORT', '1'), position(RIGHT, 'SHORT', '1')], 'rest');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createOrder).not.toHaveBeenCalled();
    expect(service.getGroup(group.id).status).toBe('single_leg');
  });

  it('treats an awaitTerminalOrder timeout as unresolved and never sends a taker retry', async () => {
    const audit: string[] = [];
    const alerts: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'timeout', state: 'OPEN', executedQuantity: '0' }));
    const runtime: LegGuardOrderRuntime = {
      createOrder,
      cancelOrder: async () => ({ id: 'timeout', state: 'PENDING_CANCEL', executedQuantity: '0' }),
      awaitTerminalOrder: async () => ({ id: 'timeout', state: 'OPEN', executedQuantity: '0' }),
    };
    const { service } = liveService({
      runtime,
      onAudit: (event) => audit.push(event),
      onLegAlert: (event) => alerts.push(event.reason ?? ''),
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 3 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_order_unresolved'));
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(alerts).toContain('flatten_order_unresolved');
    expect(service.getGroup(group.id).id).toBe(group.id);
  });

  it('uses target ratio and rounds down to the instrument lot, refusing below minimum', async () => {
    const calls: unknown[] = [];
    const runtime: LegGuardOrderRuntime = { createOrder: vi.fn(async (raw: unknown) => { calls.push(raw); return { id: 'ratio', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }; }) };
    const audit: unknown[] = [];
    const { service } = liveService({ runtime, onAudit: (event, details) => audit.push({ event, details }) });
    const group = bind(service, LEFT, RIGHT, '1', '2');
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(LEFT, 'LONG', '1', '1'), position(RIGHT, 'SHORT', '1', '0.5')], 'rest');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 1000 }).catch(() => { throw new Error(JSON.stringify({ audit, group: service.getGroup(group.id) })); });
    expect(calls[0]).toMatchObject({ symbol: LEFT, quantity: '0.5', reduceOnly: true });
    const unavailable = createService({ runtime, tradingSession: new TradingSession() });
    unavailable.setStreamStatus('live');
    const unavailableGroup = bind(unavailable);
    databaseOf(unavailable).prepare('DELETE FROM crossex_instruments WHERE symbol = ?').run(unavailableGroup.leftSymbol);
    unavailable.reconcile([position(unavailableGroup.leftSymbol, 'LONG', '1'), position(unavailableGroup.rightSymbol, 'SHORT', '0.5')], 'rest');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toHaveLength(1);
  });

  it('re-reads positions after a 0.4 maker fill before calculating the next 0.6', async () => {
    const refreshed = { current: [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0')], calls: 0 };
    let orderCount = 0;
    const createOrder = vi.fn(async (raw: unknown) => { orderCount += 1; return { id: `flatten-${orderCount}`, state: orderCount === 1 ? 'OPEN' : 'FILLED', executedQuantity: orderCount === 1 ? '0' : (raw as { quantity: string }).quantity }; });
    const runtime: LegGuardOrderRuntime = { createOrder, cancelOrder: async () => ({ state: 'CANCELLED', executedQuantity: '0.4' }) };
    const audit: unknown[] = [];
    const { service } = liveService({ runtime, onAudit: (event, details) => audit.push({ event, details }), refreshPositions: async () => {
      refreshed.calls += 1;
      return refreshed.calls === 1 ? [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0')] : [position(LEFT, 'LONG', '0.6'), position(RIGHT, 'SHORT', '0.9')];
    } });
    const group = bind(service); service.setAutoFlatten(group.id, true); service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile(refreshed.current, 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(2)).catch(() => { throw new Error(JSON.stringify({ audit, calls: createOrder.mock.calls, results: createOrder.mock.results })); });
    expect(createOrder.mock.calls[1]?.[0]).toMatchObject({ symbol: LEFT, quantity: '0.6', type: 'MARKET' });
    expect((createOrder.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({ strategyId: `LEG-GUARD-${group.id}` });
  });

  it('stops after a partial maker fill when REST lags, without touching the other leg', async () => {
    const calls: unknown[] = [];
    const audit: string[] = [];
    const createOrder = vi.fn(async (raw: unknown) => {
      calls.push(raw);
      return { id: 'lagging-maker', state: 'OPEN', executedQuantity: '0' };
    });
    const runtime: LegGuardOrderRuntime = {
      createOrder,
      cancelOrder: async () => ({ state: 'CANCELLED', executedQuantity: '0.4' }),
    };
    const { service } = liveService({
      runtime,
      onAudit: (event) => audit.push(event),
      refreshPositions: async () => [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0')],
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0')], 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_order_unresolved'), { timeout: 8_000 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ symbol: LEFT, quantity: '1', reduceOnly: true });
  }, 10_000);

  it('does not send a second order when maker cancellation is unresolved', async () => {
    const createOrder = vi.fn(async () => ({ id: 'open', state: 'OPEN', executedQuantity: '0' }));
    const { service } = liveService({ runtime: { createOrder, cancelOrder: async () => ({}) } });
    const group = bind(service); service.setAutoFlatten(group.id, true); service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 3 });
    service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createOrder).toHaveBeenCalledTimes(1);
  });

  it('stops a flatten queued while trading is locked', async () => {
    const session = new TradingSession(); session.set('live');
    let release!: () => void; const waiting = new Promise<void>((resolve) => { release = resolve; });
    const createOrder = vi.fn(async () => { session.set('readonly'); await waiting; return { id: 'locked', state: 'OPEN', executedQuantity: '0' }; });
    const cancelOrder = vi.fn(async () => ({ id: 'locked', state: 'CANCELLED', executedQuantity: '0' }));
    const { service } = liveService({ tradingSession: session, runtime: { createOrder, cancelOrder } });
    const group = bind(service); service.setAutoFlatten(group.id, true); service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 });
    service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1)); release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(cancelOrder).toHaveBeenCalledWith('locked');
  });

  it('does not retry after giving up until auto flatten is manually reset', async () => {
    const createOrder = vi.fn(async () => ({ id: `gave-up-${createOrder.mock.calls.length}`, state: 'OPEN', executedQuantity: '0' }));
    const { service } = liveService({ runtime: { createOrder, cancelOrder: async () => ({ state: 'CANCELLED', executedQuantity: '0' }) } });
    const group = bind(service); service.setAutoFlatten(group.id, true); service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    const positions = [position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0.5')]; service.reconcile(positions, 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    service.ingestEvent({ channel: 'usertrades', payload: { order_id: 'new-external', symbol: group.leftSymbol, side: 'SELL', reduce_only: true } }, positions);
    await new Promise((resolve) => setTimeout(resolve, 10)); expect(createOrder).toHaveBeenCalledTimes(1);
    service.setAutoFlatten(group.id, false); service.setAutoFlatten(group.id, true);
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(2));
  });

  it('catches createOrder errors and audits the failure', async () => {
    const audit: string[] = []; const createOrder = vi.fn(async () => { throw new Error('mock failure'); });
    const { service } = liveService({ runtime: { createOrder }, onAudit: (event) => audit.push(event) });
    const group = bind(service); service.setAutoFlatten(group.id, true); service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_failed')); expect(createOrder).toHaveBeenCalledTimes(1);
  });

  it('keeps the original four auto-flatten authorization combinations', async () => {
    for (const [enabled, live, expectedCalls] of [[true, true, 1], [false, true, 0], [true, false, 0], [false, false, 0]] as const) {
      const createOrder = vi.fn(async (raw: unknown) => ({ id: 'switch', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }));
      const session = new TradingSession(); if (live) session.set('live'); else session.set('readonly');
      const service = createService({ runtime: { createOrder }, tradingSession: session }); service.setStreamStatus('live'); const group = bind(service); if (enabled) service.setAutoFlatten(group.id, true);
      service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 }); service.reconcile([position(group.leftSymbol, 'LONG', '1'), position(group.rightSymbol, 'SHORT', '0.5')], 'rest');
      await new Promise((resolve) => setTimeout(resolve, 10)); expect(createOrder).toHaveBeenCalledTimes(expectedCalls);
    }
  });

  const settings = { imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0 };
  const residual = () => [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')];

  it('waits for a taker order to settle and never stacks a second taker on an in-flight one', async () => {
    const audit: string[] = [];
    let count = 0;
    const createOrder = vi.fn(async (raw: unknown) => {
      count += 1;
      expect(raw).toMatchObject({ reduceOnly: true });
      // Maker rests unfilled; the taker is acknowledged but still in flight.
      return { id: `order-${count}`, state: count === 1 ? 'OPEN' : 'NEW', executedQuantity: '0' };
    });
    const runtime: LegGuardOrderRuntime = {
      createOrder,
      cancelOrder: async () => ({ state: 'CANCELLED', executedQuantity: '0' }),
      awaitTerminalOrder: async (id) => ({ id, state: 'NEW', executedQuantity: '0' }),
    };
    const { service } = liveService({ runtime, onAudit: (event) => audit.push(event) });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ ...settings, maxAttempts: 3 });
    service.reconcile(residual(), 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_order_unresolved'));
    expect(createOrder).toHaveBeenCalledTimes(2);
    expect(createOrder.mock.calls[1]?.[0]).toMatchObject({ type: 'MARKET' });
  });

  it('treats a cancel rejected because the maker already filled as success', async () => {
    const audit: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'maker', state: 'OPEN', executedQuantity: '0' }));
    const runtime: LegGuardOrderRuntime = {
      createOrder,
      cancelOrder: async () => { throw new Error('order_not_cancellable'); },
      awaitTerminalOrder: async (id) => ({ id, state: 'FILLED', executedQuantity: '0.5' }),
    };
    const { service } = liveService({ runtime, onAudit: (event) => audit.push(event) });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ ...settings, maxAttempts: 3 });
    service.reconcile(residual(), 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_cancel_rejected'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(audit).not.toContain('leg_guard_flatten_failed');
    expect(audit).not.toContain('leg_guard_flatten_gave_up');
  });

  it('does nothing and raises no price alert when the refreshed legs are already balanced', async () => {
    const alerts: string[] = [];
    const audit: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'never', state: 'FILLED', executedQuantity: '1' }));
    const { service } = liveService({
      runtime: { createOrder },
      refreshPositions: async () => [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')],
      onAudit: (event) => audit.push(event),
      onLegAlert: (event) => alerts.push(event.reason ?? ''),
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ ...settings, maxAttempts: 1 });
    service.reconcile(residual(), 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_not_needed'));
    expect(createOrder).not.toHaveBeenCalled();
    expect(alerts).not.toContain('flatten_price_unavailable');
  });

  it('refuses to size an order when the position refresh returns nothing', async () => {
    const audit: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'never', state: 'FILLED', executedQuantity: '1' }));
    const { service } = liveService({
      runtime: { createOrder },
      refreshPositions: async () => null,
      onAudit: (event) => audit.push(event),
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ ...settings, maxAttempts: 1 });
    service.reconcile(residual(), 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_failed'));
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('only warns while a terminal close strategy is deliberately closing the legs', async () => {
    const createOrder = vi.fn(async () => ({ id: 'never', state: 'FILLED', executedQuantity: '1' }));
    const { service } = liveService({
      runtime: { createOrder },
      strategyRecords: () => [{
        id: 'CLOSE-1',
        status: 'RUNNING', updatedAt: new Date().toISOString(),
        kind: 'position',
        config: { closePlan: { targets: [{ symbol: LEFT }, { symbol: RIGHT }] } },
      }],
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ ...settings, maxAttempts: 1 });
    service.reconcile(residual(), 'rest');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getGroup(group.id).status).toBe('warning');
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('still escalates a LIQ during a terminal close', () => {
    const { service } = liveService({
      strategyRecords: () => [{
        id: 'CLOSE-1', status: 'RUNNING', updatedAt: new Date().toISOString(), kind: 'position', config: { closePlan: { targets: [{ symbol: LEFT }] } },
      }],
    });
    const group = bind(service);
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')], 'rest');
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'liq', symbol: LEFT, attribute: 'LIQ', state: 'FILLED', executed_qty: '1' },
    }, [position(RIGHT, 'SHORT', '1')], { source: 'websocket', completeSnapshot: true });
    expect(service.getGroup(group.id).status).toBe('single_leg');
  });

  it('keeps a running opening pair in warning while the second leg is delayed', async () => {
    const pauses: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '1' }));
    const { service } = liveService({
      runtime: { createOrder },
      onStrategyPause: async (id) => { pauses.push(id); },
      strategyRecords: () => [{
        id: 'PAIR-RUNNING', status: 'RUNNING', kind: 'position', updatedAt: new Date().toISOString(),
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
      }],
    });
    const now = new Date().toISOString();
    databaseOf(service).prepare(`INSERT INTO execution_strategies (id, kind, environment, status, config_json, created_at, updated_at)
      VALUES ('PAIR-RUNNING', 'position', 'live', 'RUNNING', '{}', ?, ?)`).run(now, now);
    service.reconcile(balancedPair(), 'rest');
    const group = service.listGroups()[0]!;
    service.setAutoFlatten(group.id, true);
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.currentGroups()[0]).toMatchObject({ status: 'warning', reason: 'opening_in_progress' });
    expect(createOrder).not.toHaveBeenCalled();
    expect(pauses).toHaveLength(0);
  });

  it('lets a REST-confirmed ADL reduction outrank opening-in-progress warning', async () => {
    let clock = 1_000;
    const pauses: string[] = [];
    const { service } = liveService({
      now: () => clock,
      onStrategyPause: async (id) => { pauses.push(id); },
      strategyRecords: () => [{
        id: 'PAIR-ADL', status: 'RUNNING', kind: 'position',
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
      }],
    });
    const now = new Date().toISOString();
    databaseOf(service).prepare(`INSERT INTO execution_strategies (id, kind, environment, status, config_json, created_at, updated_at)
      VALUES ('PAIR-ADL', 'position', 'live', 'RUNNING', '{}', ?, ?)`).run(now, now);
    const balanced = [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')];
    const reduced = [position(LEFT, 'LONG', '0'), position(RIGHT, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    const group = service.listGroups()[0]!;
    service.ingestEvent({
      channel: 'order',
      payload: { order_id: 'opening-adl', symbol: LEFT, attribute: 'ADL', state: 'FILLED', executed_qty: '1' },
    }, reduced, { source: 'websocket', completeSnapshot: true, snapshotAt: 1_000 });
    expect(service.currentGroups()[0]?.status).toBe('warning');
    clock = 2_000;
    service.reconcile(reduced, 'rest', { snapshotAt: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'CrossEx order attribute ADL' });
    expect(pauses).toContain('PAIR-ADL');
    expect(group.status).toBe('normal');
  });

  it('classifies a usertrades fill by the system attribute of its external order', () => {
    const alerts: string[] = [];
    let clock = 1_000;
    const { service } = liveService({ now: () => clock, onLegAlert: (event) => alerts.push(event.reason ?? '') });
    bind(service);
    const balanced = [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')];
    const reduced = [position(LEFT, 'LONG', '0.5'), position(RIGHT, 'SHORT', '1')];
    service.reconcile(balanced, 'rest', { snapshotAt: 900 });
    // The order push carries no fill yet, so only the usertrades push can trigger.
    service.ingestEvent({ channel: 'order', payload: { order_id: 'adl-1', symbol: LEFT, attribute: 'ADL', state: 'OPEN' } }, balanced, { source: 'websocket', snapshotAt: 1_000 });
    service.ingestEvent({ channel: 'usertrades', payload: { order_id: 'adl-1', symbol: LEFT, side: 'BUY' } }, reduced, { source: 'websocket', snapshotAt: 1_000 });
    expect(alerts).not.toContain('CrossEx order attribute ADL');
    clock = 2_000;
    service.reconcile(reduced, 'rest', { snapshotAt: 2_000 });
    expect(alerts).toContain('CrossEx order attribute ADL');
  });

  it('audits instead of throwing when a strategy group cannot be stored', () => {
    const audit: string[] = [];
    const { service } = liveService({
      onAudit: (event) => audit.push(event),
      strategyRecords: () => [{
        id: 'MISSING-ROW', status: 'RUNNING', kind: 'position',
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1' },
      }],
    });
    expect(() => service.reconcile(balancedPair(), 'rest')).not.toThrow();
    expect(audit).toContain('leg_guard_strategy_group_failed');
  });

  it('does not create hedge groups from close plans or reduce-only runs', () => {
    const base = { leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1' };
    const { service } = liveService({
      strategyRecords: () => [
        { id: 'CLOSE-1', status: 'RUNNING', kind: 'position', config: { ...base, kind: 'position', reduceOnly: true } },
        { id: 'CLOSE-2', status: 'RUNNING', kind: 'position', config: { ...base, kind: 'position', reduceOnly: false, closePlan: { targets: [] } } },
      ],
    });
    service.reconcile(balancedPair(), 'rest');
    expect(service.listGroups()).toHaveLength(0);
  });

  it('creates a hedge group from a running opening pair strategy', () => {
    const { service } = liveService({
      strategyRecords: () => [{
        id: 'PAIR-1', status: 'RUNNING', kind: 'position',
        config: { kind: 'position', leftVenue: 'BINANCE', rightVenue: 'OKX', asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
      }],
    });
    const now = new Date().toISOString();
    databaseOf(service).prepare(`INSERT INTO execution_strategies (id, kind, environment, status, config_json, created_at, updated_at)
      VALUES ('PAIR-1', 'position', 'live', 'RUNNING', '{}', ?, ?)`).run(now, now);
    service.reconcile(balancedPair(), 'rest');
    expect(service.listGroups()).toMatchObject([{ leftSymbol: LEFT, rightSymbol: RIGHT, source: 'strategy', sourceStrategyId: 'PAIR-1' }]);
  });
});

describe('leg guard order fence and session gate', () => {
  it('refuses to flatten while another order is still open on the residual symbol', async () => {
    const audit: string[] = [];
    const createOrder = vi.fn(async () => ({ id: 'never', state: 'FILLED', executedQuantity: '0.5' }));
    const { service } = liveService({
      runtime: { createOrder, listOpenOrders: () => [{ id: 'leftover', symbol: LEFT }] },
      onAudit: (event) => audit.push(event),
    });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(audit).toContain('leg_guard_flatten_open_order_exists'));
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('never marks flatten orders riskReducing, so the runtime enforces the live lock at submit', async () => {
    const createOrder = vi.fn(async (...args: unknown[]) => ({
      id: 'ok', state: 'FILLED', executedQuantity: (args[0] as { quantity: string }).quantity,
    }));
    const { service } = liveService({ runtime: { createOrder } });
    const group = bind(service);
    service.setAutoFlatten(group.id, true);
    service.updateSettings({ imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 1 });
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.5')], 'rest');
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(createOrder.mock.calls[0]?.[1]).not.toHaveProperty('riskReducing');
  });
});

interface OpeningOverrides { id?: string; status?: string; left?: string; right?: string; updatedAt?: number; createdAt?: number; rightVenue?: string; kind?: string }

function openingRecord(overrides: OpeningOverrides = {}): Record<string, unknown> {
  const { id = 'OPEN-1', status = 'RUNNING', left = '1', right = '0', updatedAt = Date.now(), createdAt = 1_000, rightVenue = 'OKX', kind = 'position' } = overrides;
  return {
    id, status, kind, filledLeft: left, filledRight: right,
    createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(),
    config: { kind, leftVenue: 'BINANCE', rightVenue, asset: 'BTC', leftSide: 'BUY', rightSide: 'SELL', totalAmount: '1', reduceOnly: false },
  };
}

function persistStrategy(service: LegGuardService, id = 'OPEN-1'): void {
  const now = new Date().toISOString();
  databaseOf(service).prepare(`INSERT INTO execution_strategies (id, kind, environment, status, config_json, created_at, updated_at)
    VALUES (?, 'position', 'live', 'RUNNING', '{}', ?, ?)`).run(id, now, now);
}

describe('leg guard opening with only the first leg filled', () => {
  const firstLeg = () => [position(LEFT, 'LONG', '1')];
  const noGrace = { imbalancePct: '5', graceSeconds: 0, adlWarnRank: 4, makerWaitSeconds: 0, maxAttempts: 2 };

  it('watches a running opening from the first fill, with auto-flatten off and only a warning', () => {
    const { service } = liveService({ strategyRecords: () => [openingRecord()] });
    persistStrategy(service);
    service.reconcile(firstLeg(), 'rest');
    expect(service.currentGroups()).toHaveLength(1);
    expect(service.currentGroups()[0]).toMatchObject({
      sourceStrategyId: 'OPEN-1', status: 'warning', reason: 'opening_in_progress', autoFlattenEnabled: false,
    });
  });

  it('escalates and pauses a running opening whose second leg never fills, even while it keeps updating', async () => {
    let clock = Date.now();
    const pauses: string[] = [];
    const { service } = liveService({
      now: () => clock,
      strategyRecords: () => [openingRecord({ updatedAt: clock })],
      onStrategyPause: async (id) => { pauses.push(id); },
    });
    persistStrategy(service);
    service.reconcile(firstLeg(), 'rest');
    clock += 4 * 60_000;
    service.reconcile(firstLeg(), 'rest');
    expect(service.currentGroups()[0]?.status).toBe('warning');
    clock += 2 * 60_000;
    service.reconcile(firstLeg(), 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ status: 'single_leg', reason: 'Single leg position missing' });
    await vi.waitFor(() => expect(pauses).toEqual(['OPEN-1']));
  });

  it.each([
    { name: 'hedged fills next to a position the user already held', right: '1', held: ['101', '1'], paused: false },
    { name: 'a leg that lost part of its fills', right: '1', held: ['1', '0.5'], paused: true },
    { name: 'a second leg that never filled', right: '0', held: ['101', '0'], paused: true },
  ])('judges a long-running opening by its own fills: $name', async ({ right, held, paused }) => {
    let clock = Date.now();
    const pauses: string[] = [];
    const { service } = liveService({
      now: () => clock,
      strategyRecords: () => [openingRecord({ right, updatedAt: clock })],
      onStrategyPause: async (id) => { pauses.push(id); },
    });
    persistStrategy(service);
    for (let minute = 0; minute <= 8; minute += 2) {
      service.reconcile([position(LEFT, 'LONG', held[0]!), position(RIGHT, 'SHORT', held[1]!)], 'rest');
      clock += 2 * 60_000;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pauses).toEqual(paused ? ['OPEN-1'] : []);
  });

  it.each(['PAUSED', 'STOPPED', 'PAUSE_PENDING_REMOTE'])('protects an opening that became %s before the guard saw both legs', (status) => {
    const { service } = liveService({ strategyRecords: () => [openingRecord({ status })] });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile(firstLeg(), 'rest');
    expect(service.currentGroups()[0]).toMatchObject({ sourceStrategyId: 'OPEN-1', status: 'single_leg' });
  });

  it('protects a stopped opening whose second leg filled only partly', () => {
    const { service } = liveService({ strategyRecords: () => [openingRecord({ status: 'STOPPED', right: '0.4' })] });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile([...firstLeg(), position(RIGHT, 'SHORT', '0.4')], 'rest');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
  });

  it('never claims positions the strategy did not open', () => {
    const cases: Array<[Record<string, unknown>, PortfolioFuturesPosition[]]> = [
      [openingRecord({ left: '0' }), firstLeg()], // pre-existing position, no fill yet
      [openingRecord(), [position(LEFT, 'SHORT', '1')]], // opposite direction
      [openingRecord(), [position(RIGHT, 'SHORT', '1')]], // the filled leg is gone
      [openingRecord({ status: 'PAUSED', updatedAt: Date.now() - 25 * 60 * 60_000 }), [position(LEFT, 'LONG', '2')]], // old, and no longer its size
      [openingRecord({ status: 'COMPLETED' }), firstLeg()],
      [openingRecord({ kind: 'auto' }), firstLeg()],
    ];
    for (const [record, positions] of cases) {
      const { service } = liveService({ strategyRecords: () => [record] });
      persistStrategy(service);
      service.reconcile(positions, 'rest');
      expect(service.listGroups()).toHaveLength(0);
    }
  });

  it('ignores a first-leg remainder too small for the other venue to hedge', () => {
    const { service } = liveService({ strategyRecords: () => [openingRecord({ left: '0.05' })] });
    persistStrategy(service);
    service.reconcile([position(LEFT, 'LONG', '0.05')], 'rest');
    expect(service.listGroups()).toHaveLength(0);
  });

  it('does not bring back an unbound group until the strategy fills again', () => {
    let left = '1';
    const { service } = liveService({ strategyRecords: () => [openingRecord({ status: 'PAUSED', left })] });
    persistStrategy(service);
    service.reconcile(firstLeg(), 'rest');
    service.unbindGroup(service.listGroups()[0]!.id);
    service.reconcile(firstLeg(), 'rest');
    expect(service.listGroups()).toHaveLength(0);
    left = '2';
    service.reconcile([position(LEFT, 'LONG', '2')], 'rest');
    expect(service.listGroups()).toHaveLength(1);
  });

  it('replaces the leftover group of an older trade, but not one that still holds a position', () => {
    const records = [
      openingRecord({ id: 'NEW', createdAt: 2_000 }),
      openingRecord({ id: 'OLD', status: 'COMPLETED', right: '1', rightVenue: 'BYBIT' }),
    ];
    let active = [openingRecord({ id: 'OLD', right: '1', rightVenue: 'BYBIT' })];
    const { service } = liveService({ strategyRecords: () => active });
    persistStrategy(service, 'OLD'); persistStrategy(service, 'NEW');
    const bybit = 'BYBIT_FUTURE_BTC_USDT';
    service.reconcile([...firstLeg(), position(bybit, 'SHORT', '1')], 'rest');
    active = records;
    service.reconcile([position(LEFT, 'LONG', '2'), position(bybit, 'SHORT', '1')], 'rest');
    expect(service.listGroups().map((group) => group.sourceStrategyId)).toEqual(['OLD']);
    service.reconcile(firstLeg(), 'rest');
    expect(service.listGroups()).toHaveLength(1);
    expect(service.listGroups()[0]).toMatchObject({ sourceStrategyId: 'NEW', rightSymbol: RIGHT, autoFlattenEnabled: false });
  });

  it('relinks the same pair to the newer strategy once, keeping the group stable between snapshots', () => {
    let active = [openingRecord({ id: 'OLD', status: 'PAUSED' })];
    const { service } = liveService({ strategyRecords: () => active });
    persistStrategy(service, 'OLD'); persistStrategy(service, 'NEW');
    service.reconcile(firstLeg(), 'rest');
    const id = service.listGroups()[0]!.id;
    service.setAutoFlatten(id, true);
    active = [openingRecord({ id: 'NEW', status: 'PAUSED', createdAt: 2_000 }), ...active];
    for (let round = 0; round < 3; round += 1) {
      service.reconcile(firstLeg(), 'rest');
      expect(service.listGroups()).toMatchObject([{ id, sourceStrategyId: 'NEW', autoFlattenEnabled: true }]);
    }
  });

  it('never replaces a manually bound group', () => {
    const { service } = liveService({ strategyRecords: () => [openingRecord({ createdAt: Date.now() + 60_000 })] });
    persistStrategy(service);
    const manual = bind(service);
    service.reconcile(firstLeg(), 'rest');
    expect(service.listGroups().map((group) => group.id)).toEqual([manual.id]);
  });

  it('still protects an opening that ended days ago when the position equals its fills', () => {
    const { service } = liveService({ strategyRecords: () => [openingRecord({ status: 'STOPPED', updatedAt: Date.now() - 72 * 60 * 60_000 })] });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile(firstLeg(), 'rest');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
  });

  it.each([
    { name: 'mixed with 0.4 of the user\'s own', held: ['1.4', '0.4'], order: null },
    { name: 'left leg liquidated after a partial opening', held: ['0', '0.4'], order: { symbol: RIGHT, side: 'BUY', quantity: '0.4' } },
    { name: 'right leg liquidated after a partial opening', held: ['1', '0'], order: { symbol: LEFT, side: 'SELL', quantity: '1' } },
  ])('limits auto-flatten to the strategy\'s own fills: $name', async ({ held, order }) => {
    const createOrder = vi.fn(async (raw: unknown) => ({ id: 'partial', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity }));
    const alerts: Array<string | null> = [];
    const now = () => (createOrder.mock.calls.length > 0 ? [] : [position(LEFT, 'LONG', held[0]!), position(RIGHT, 'SHORT', held[1]!)]);
    let record = openingRecord({ right: '0.4' });
    const { service } = liveService({
      runtime: { createOrder }, strategyRecords: () => [record], refreshPositions: async () => now(),
      onLegAlert: (event) => { alerts.push(event.reason); },
    });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile([position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '0.4')], 'rest');
    service.setAutoFlatten(service.listGroups()[0]!.id, true);
    record = openingRecord({ right: '0.4', status: 'PAUSED' });
    service.reconcile(now(), 'rest');
    if (order) {
      await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
      expect(createOrder.mock.calls[0]![0]).toMatchObject({ ...order, reduceOnly: true });
    } else {
      await vi.waitFor(() => expect(alerts).toContain('flatten_size_unavailable'));
      expect(createOrder).not.toHaveBeenCalled();
    }
  });

  it('alerts but never flattens when the leg includes a position the strategy did not open', async () => {
    const createOrder = vi.fn(async () => ({ id: 'must-not-send', state: 'FILLED', executedQuantity: '1' }));
    const alerts: Array<string | null> = [];
    const mixed = () => [position(LEFT, 'LONG', '100')];
    const { service } = liveService({
      runtime: { createOrder },
      strategyRecords: () => [openingRecord({ status: 'PAUSED' })],
      refreshPositions: async () => mixed(),
      onLegAlert: (event) => { alerts.push(event.reason); },
    });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile(mixed(), 'rest');
    expect(service.currentGroups()[0]?.status).toBe('single_leg');
    service.setAutoFlatten(service.listGroups()[0]!.id, true);
    await vi.waitFor(() => expect(alerts).toContain('flatten_size_unavailable'));
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('flattens the filled leg reduce-only, and only after the user enables auto-flatten', async () => {
    let held = '1';
    const createOrder = vi.fn(async (raw: unknown) => {
      held = '0';
      return { id: 'first-leg', state: 'FILLED', executedQuantity: (raw as { quantity: string }).quantity };
    });
    const { service } = liveService({
      runtime: { createOrder },
      strategyRecords: () => [openingRecord({ status: 'PAUSED' })],
      refreshPositions: async () => (held === '0' ? [] : firstLeg()),
    });
    persistStrategy(service);
    service.updateSettings(noGrace);
    service.reconcile(firstLeg(), 'rest');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createOrder).not.toHaveBeenCalled();
    service.setAutoFlatten(service.listGroups()[0]!.id, true);
    await vi.waitFor(() => expect(createOrder).toHaveBeenCalledTimes(1));
    expect(createOrder.mock.calls[0]![0]).toMatchObject({ symbol: LEFT, side: 'SELL', quantity: '1', reduceOnly: true, positionSide: 'LONG' });
  });
});

function balancedPair(): PortfolioFuturesPosition[] {
  return [position(LEFT, 'LONG', '1'), position(RIGHT, 'SHORT', '1')];
}
