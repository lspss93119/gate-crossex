import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import {
  HedgeGroupSchema,
  LegGuardSettingsSchema,
  type HedgeGroup,
  type HedgeGroupDirection,
  type HedgeGroupStatus,
  type LegGuardSettings,
  type PortfolioFuturesPosition,
} from '@gate-crossex/shared-types';
import type { PrivateCrossExEvent, PrivateStreamState } from './private-stream.js';
import {
  isTerminalOrderState,
  type CreateStrategyInput,
  type PlaceOrderMetadata,
  type TradingRuntime,
} from './trading-runtime.js';
import type { TradingSession } from './trading-session.js';
import { legsOf } from './strategy-engine.js';

export interface LegGuardPosition {
  symbol: string;
  direction: HedgeGroupDirection;
  quantity: string;
  notional: string;
  markPrice?: string;
  crossExAdlRank?: string | null;
}

export interface LegGuardSnapshotMeta {
  source: 'cache' | 'rest' | 'websocket';
  completeSnapshot: boolean;
  snapshotAt: number;
}

export interface LegGuardEvaluation {
  status: HedgeGroupStatus;
  leftQuantity: string;
  rightQuantity: string;
  leftNotional: string;
  rightNotional: string;
  differencePct: string;
  reason: string | null;
  mismatchSince: number | null;
  dataAvailable: boolean;
}

export interface LegGuardEvaluationInput {
  group: Pick<HedgeGroup, 'leftDirection' | 'rightDirection'>;
  left: LegGuardPosition | null;
  right: LegGuardPosition | null;
  now: number;
  mismatchSince: number | null;
  imbalancePct: string;
  graceSeconds: number;
  adlWarnRank: number;
  streamHealthy: boolean;
  source: 'websocket' | 'rest';
  immediateReason?: string | null;
  completeSnapshot?: boolean;
  snapshotAt?: number;
  /** A reduce-only / timed-close strategy is deliberately closing one of this group's legs. */
  closingInProgress?: boolean;
  /** A running opening pair is still inside its maker/taker fill window. */
  openingInProgress?: boolean;
  /** A non-LIQ external reduction confirmed by REST; it bypasses grace only when imbalanced. */
  externalReason?: string | null;
}

const SPECIAL_ATTRIBUTES = new Set(['LIQ', 'REDUCE', 'ADL']);
const REST_SNAPSHOT_MAX_AGE_MS = 2 * 60_000;
/**
 * Gate's private position push has been seen reporting a quantity of 0 around funding settlement
 * while the position still exists. A missing or shrunken leg seen only on the push therefore stays a
 * warning until an exchange REST snapshot confirms it. LIQ order attributes still escalate at once.
 */
export const AWAITING_CONFIRMATION = 'Awaiting exchange confirmation';
const CONFIRMATION_REQUEST_INTERVAL_MS = 10_000;
const EXTERNAL_CONFIRMATION_TIMEOUT_MS = 60_000;
/** An opening pair only counts as "filling" while its record was updated this recently. */
const OPENING_PROGRESS_WINDOW_MS = 5 * 60_000;
/** After this long, a paused or stopped opening is only adopted if the position still equals its fills exactly. */
const ENDED_OPENING_WINDOW_MS = 24 * 60 * 60_000;
const ENDED_OPENING_STATUSES = new Set(['PAUSED', 'STOPPED', 'PAUSE_PENDING_REMOTE', 'STOP_PENDING_REMOTE']);
/** Statuses in which the engine may still trade for a strategy, so its group must not be replaced. */
const ENGINE_OWNED_STATUSES = new Set(['RUNNING', 'PAUSE_PENDING_REMOTE', 'STOP_PENDING_REMOTE']);
/** If REST cannot confirm for this long after grace, escalate anyway so strategies pause and the user is alerted. */
const CONFIRMATION_TIMEOUT_MS = 2 * 60_000;
const GRACE_CHECK_MIN_DELAY_MS = 500;
/** While a mismatch lasts, re-check at least this often (drives the REST-outage escalation too). */
const GRACE_RECHECK_INTERVAL_MS = 15_000;
export const UNCONFIRMED_SINGLE_LEG = 'Single leg not confirmed: exchange snapshot unavailable';
export const EXTERNAL_UNCONFIRMED = 'External reduction not confirmed by exchange snapshot';

function decimal(value: string | number | null | undefined): Decimal {
  try {
    const result = new Decimal(value ?? 0);
    return result.isFinite() && result.gte(0) ? result : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function signedDecimal(value: string | number | null | undefined): Decimal {
  try {
    const result = new Decimal(value ?? 0);
    return result.isFinite() ? result : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function rank(value: string | null | undefined): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 5 ? parsed : null;
}

function positionNotional(position: LegGuardPosition | null): Decimal {
  if (!position) return new Decimal(0);
  const explicit = decimal(position.notional);
  if (explicit.gt(0)) return explicit;
  return decimal(position.quantity).mul(decimal(position.markPrice));
}

function positionDirectionMatches(position: LegGuardPosition | null, expected: HedgeGroupDirection): boolean {
  return position === null || position.direction === expected;
}

/** Pure state transition. dataAvailable=false is never actionable. */
export function evaluateLegGuard(input: LegGuardEvaluationInput): LegGuardEvaluation {
  const snapshotAt = input.snapshotAt ?? input.now;
  const complete = input.completeSnapshot ?? true;
  const staleRest = input.source === 'rest' && input.now - snapshotAt > REST_SNAPSHOT_MAX_AGE_MS;
  const unavailable = !complete || (input.source === 'websocket' && !input.streamHealthy) || staleRest;
  const leftQuantity = decimal(input.left?.quantity);
  const rightQuantity = decimal(input.right?.quantity);
  const leftNotional = positionNotional(input.left);
  const rightNotional = positionNotional(input.right);
  const maximum = Decimal.max(leftNotional, rightNotional);
  const differencePct = maximum.gt(0)
    ? leftNotional.minus(rightNotional).abs().div(maximum).mul(100)
    : new Decimal(0);
  const output = (
    status: HedgeGroupStatus,
    reason: string | null,
    mismatchSince: number | null,
    dataAvailable = true,
  ): LegGuardEvaluation => ({
    status,
    leftQuantity: leftQuantity.toString(),
    rightQuantity: rightQuantity.toString(),
    leftNotional: leftNotional.toString(),
    rightNotional: rightNotional.toString(),
    differencePct: differencePct.toString(),
    reason,
    mismatchSince,
    dataAvailable,
  });

  // Only the push sees the leg loss: wait for REST, unless REST has been unavailable for too long.
  const pushOnly = (started: number): LegGuardEvaluation => (
    input.now - started >= input.graceSeconds * 1_000 + CONFIRMATION_TIMEOUT_MS
      ? output('single_leg', UNCONFIRMED_SINGLE_LEG, started)
      : output('warning', AWAITING_CONFIRMATION, started)
  );

  if (unavailable) return output('normal', null, input.mismatchSince, false);
  if (!positionDirectionMatches(input.left, input.group.leftDirection)
    || !positionDirectionMatches(input.right, input.group.rightDirection)) {
    if (input.source === 'websocket') {
      const started = input.mismatchSince ?? input.now;
      return input.now - started >= input.graceSeconds * 1_000 ? pushOnly(started) : output('warning', AWAITING_CONFIRMATION, started);
    }
    return output('single_leg', 'direction_mismatch', input.now);
  }
  if (input.immediateReason) return output('single_leg', input.immediateReason, input.now);
  if (input.closingInProgress) {
    const balanced = !maximum.gt(0) || differencePct.lte(decimal(input.imbalancePct));
    return balanced ? output('normal', null, null) : output('warning', 'closing_in_progress', null);
  }

  const threshold = decimal(input.imbalancePct);
  const oneLegMissing = (leftQuantity.isZero() && rightQuantity.gt(0))
    || (rightQuantity.isZero() && leftQuantity.gt(0));
  if (input.externalReason && input.source === 'rest') {
    return oneLegMissing || differencePct.gt(threshold)
      ? output('single_leg', input.externalReason, input.now)
      : output('warning', input.externalReason, null);
  }
  if (input.openingInProgress) {
    return oneLegMissing || differencePct.gt(threshold)
      ? output('warning', 'opening_in_progress', input.mismatchSince ?? input.now)
      : output('normal', null, null);
  }
  if (oneLegMissing) {
    const started = input.mismatchSince ?? input.now;
    const graceElapsed = input.now - started >= input.graceSeconds * 1_000;
    if (graceElapsed && input.source === 'websocket') return pushOnly(started);
    return graceElapsed
      ? output('single_leg', 'Single leg position missing', started)
      : output('warning', 'Single leg within grace period', started);
  }
  if (!maximum.gt(0) || differencePct.lte(threshold)) {
    const adl = Math.max(rank(input.left?.crossExAdlRank) ?? 0, rank(input.right?.crossExAdlRank) ?? 0);
    return adl >= input.adlWarnRank
      ? output('warning', `ADL rank ${adl}`, null)
      : output('normal', null, null);
  }

  const started = input.mismatchSince ?? input.now;
  const graceElapsed = input.now - started >= input.graceSeconds * 1_000;
  if (graceElapsed && input.source === 'websocket') return pushOnly(started);
  if (graceElapsed) return output('single_leg', 'Imbalance persisted beyond grace period', started);
  const adl = Math.max(rank(input.left?.crossExAdlRank) ?? 0, rank(input.right?.crossExAdlRank) ?? 0);
  return adl >= input.adlWarnRank
    ? output('warning', `ADL rank ${adl}`, started)
    : output('warning', 'Imbalance within grace period', started);
}

export interface LegGuardAlertEvent extends LegGuardEvaluation {
  groupId: string;
  asset: string;
  sourceStrategyId: string | null;
  createdAt: string;
}

interface GroupRow {
  id: string; asset: string; left_symbol: string; right_symbol: string;
  left_direction: string; right_direction: string; left_target_quantity: string; right_target_quantity: string;
  created_at: string; source: string; source_strategy_id: string | null; status: string;
  auto_flatten_enabled: number;
}

interface SettingsRow {
  imbalance_pct: string; grace_seconds: number; adl_warn_rank: number;
  maker_wait_seconds: number; max_attempts: number;
}

interface PendingExternalReason {
  reason: string;
  symbol: string;
  eventAt: number;
  beforeQuantity: string | null;
  /** REST confirmed the reduction while a deliberate close was running; re-judge once it ends. */
  confirmedDuringClose?: boolean;
}

interface FlattenOrder { id: string; state: string; executedQuantity?: string; }

interface FlattenPlan {
  symbol: string;
  direction: HedgeGroupDirection;
  side: 'BUY' | 'SELL';
  amount: Decimal;
  price: string;
}

interface LockedFlattenTarget {
  symbol: string;
  direction: HedgeGroupDirection;
  side: 'BUY' | 'SELL';
  price: string;
  initialResidual: Decimal;
  initialQuantity: Decimal;
}

type FlattenPlanResult =
  | { plan: FlattenPlan }
  | { balanced: true }
  | { blocked: 'flatten_data_unavailable' | 'direction_mismatch' | 'flatten_size_unavailable' | 'flatten_price_unavailable' };

/** Upper bound on waiting for a taker (IOC) order or a cancel to reach a terminal state. */
const ORDER_SETTLE_TIMEOUT_MS = 30_000;
/** Bounded REST confirmation window after a partial flatten fill. */
const POSITION_REFRESH_MAX_POLLS = 10;
const POSITION_REFRESH_POLL_MS = 500;

export interface LegGuardOrderRuntime {
  createOrder(raw: unknown, metadata?: PlaceOrderMetadata): Promise<FlattenOrder>;
  cancelOrder?(id: string): Promise<unknown>;
  awaitTerminalOrder?(id: string, timeoutMs: number): Promise<FlattenOrder>;
  listOpenOrders?(): Array<{ id: string; symbol: string }>;
}

export interface LegGuardMarketData { bestBid?: string | null; bestAsk?: string | null; markPrice?: string | null; }

export interface LegGuardServiceOptions {
  runtime?: TradingRuntime | LegGuardOrderRuntime;
  tradingSession?: TradingSession;
  now?: () => number;
  strategyRecords?: () => Array<Record<string, unknown>>;
  refreshPositions?: () => Promise<PortfolioFuturesPosition[] | null>;
  marketData?: (symbol: string) => LegGuardMarketData | null;
  onStrategyPause?: (strategyId: string, reason: string) => Promise<void>;
  onLegAlert?: (event: LegGuardAlertEvent) => unknown;
  onAudit?: (event: string, details: Record<string, unknown>) => unknown;
  /** Ask for a fresh exchange REST snapshot to confirm a leg change seen only on the push. */
  onConfirmationNeeded?: () => void;
}

function groupFromRow(row: GroupRow): HedgeGroup {
  return HedgeGroupSchema.parse({
    id: row.id, asset: row.asset, leftSymbol: row.left_symbol, rightSymbol: row.right_symbol,
    leftDirection: row.left_direction, rightDirection: row.right_direction,
    leftTargetQuantity: row.left_target_quantity, rightTargetQuantity: row.right_target_quantity,
    createdAt: row.created_at, source: row.source, sourceStrategyId: row.source_strategy_id,
    status: row.status, autoFlattenEnabled: row.auto_flatten_enabled === 1,
  });
}

function settingsFromRow(row: SettingsRow): LegGuardSettings {
  return LegGuardSettingsSchema.parse({
    imbalancePct: row.imbalance_pct, graceSeconds: row.grace_seconds, adlWarnRank: row.adl_warn_rank,
    makerWaitSeconds: row.maker_wait_seconds, maxAttempts: row.max_attempts,
  });
}

function directionForSide(side: string): HedgeGroupDirection {
  return side.toUpperCase() === 'SELL' ? 'SHORT' : 'LONG';
}
function assetFromSymbol(symbol: string): string { return symbol.split('_')[2] ?? symbol; }

function normalizedPosition(position: PortfolioFuturesPosition): LegGuardPosition {
  const signedQuantity = signedDecimal(position.quantity);
  const explicitSide = position.positionSide.toUpperCase();
  const direction = explicitSide === 'SHORT'
    ? 'SHORT'
    : explicitSide === 'LONG'
      ? 'LONG'
      : signedQuantity.lt(0) ? 'SHORT' : 'LONG';
  return {
    symbol: position.symbol,
    direction,
    quantity: signedQuantity.abs().toString(),
    notional: signedDecimal(position.value).abs().toString(),
    markPrice: position.markPrice, crossExAdlRank: position.crossExAdlRank ?? null,
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
export class LegGuardService {
  private readonly now: () => number;
  private readonly listeners = new Set<(group: HedgeGroup) => void>();
  private readonly removedListeners = new Set<(id: string) => void>();
  private readonly latestEvaluation = new Map<string, HedgeGroup>();
  private lastConfirmationRequestAt = Number.NEGATIVE_INFINITY;
  /** Confirmed single legs (REST, LIQ/ADL event, or REST timeout); a later push must not downgrade them. */
  private readonly confirmedSingleLeg = new Map<string, LegGuardEvaluation>();
  /** Re-check a group when its grace period ends, even if no new data arrives. */
  private readonly graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly mismatchSince = new Map<string, number>();
  private readonly lastAlertStatus = new Map<string, HedgeGroupStatus>();
  private readonly flattening = new Set<string>();
  private readonly flattenGaveUp = new Set<string>();
  private readonly groupQueues = new Map<string, Promise<void>>();
  private positions = new Map<string, LegGuardPosition>();
  private streamState: PrivateStreamState = 'disconnected';
  private snapshotMeta: LegGuardSnapshotMeta = { source: 'cache', completeSnapshot: false, snapshotAt: 0 };
  private readonly orderAttributes = new Map<string, string>();
  /** Non-LIQ reductions wait for the REST refresh triggered by the push. */
  private readonly pendingExternalReasons = new Map<string, PendingExternalReason>();
  /** Single legs whose flatten was held back (stream down / not live); retried once that clears. */
  private readonly flattenDeferred = new Set<string>();
  /** LIQ evidence that arrived while data was unavailable; applied at the next usable evaluation. */
  private readonly pendingLiquidations = new Map<string, { reason: string; symbol: string; orderId: string | null }>();
  private readonly externalConfirmationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly expiredExternalWarnings = new Set<string>();
  private readonly options: LegGuardServiceOptions;

  constructor(private readonly database: Database.Database, options: LegGuardServiceOptions = {}) {
    this.options = options;
    this.now = options.now ?? Date.now;
    // Unlocking live mode retries flattens held back while locked: fetch a fresh REST snapshot,
    // whose evaluation re-queues them (never from the positions seen before the unlock).
    options.tradingSession?.subscribe((event) => {
      if (event.payload.mode === 'live' && this.flattenDeferred.size > 0) this.requestConfirmation(true);
    });
  }

  /** Notified after a group is unbound, so clients drop it instead of keeping a stale copy. */
  subscribeRemoved(listener: (id: string) => void): () => void {
    this.removedListeners.add(listener);
    return () => this.removedListeners.delete(listener);
  }

  subscribe(listener: (group: HedgeGroup) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Groups with the latest evaluated quantities, difference and reason, for display. */
  currentGroups(): HedgeGroup[] {
    return this.listGroups().map((group) => {
      const latest = this.latestEvaluation.get(group.id);
      return latest ? { ...group, leftQuantity: latest.leftQuantity, rightQuantity: latest.rightQuantity, differencePct: latest.differencePct, reason: latest.reason } : group;
    });
  }

  listGroups(): HedgeGroup[] {
    return (this.database
      .prepare('SELECT * FROM hedge_groups ORDER BY created_at, id')
      .all() as GroupRow[])
      .map(groupFromRow);
  }

  settings(): LegGuardSettings {
    const row = this.database
      .prepare(
        'SELECT imbalance_pct, grace_seconds, adl_warn_rank, maker_wait_seconds, max_attempts '
        + 'FROM leg_guard_settings WHERE singleton = 1',
      )
      .get() as SettingsRow | undefined;
    return row
      ? settingsFromRow(row)
      : {
        imbalancePct: '5',
        graceSeconds: 30,
        adlWarnRank: 4,
        makerWaitSeconds: 10,
        maxAttempts: 3,
      };
  }

  bindGroup(input: {
    asset: string;
    leftSymbol: string;
    rightSymbol: string;
    leftDirection: HedgeGroupDirection;
    rightDirection: HedgeGroupDirection;
    leftTargetQuantity: string;
    rightTargetQuantity: string;
  }): HedgeGroup {
    if (input.leftSymbol === input.rightSymbol
      || input.leftDirection === input.rightDirection) {
      throw new Error('hedge_group_legs_must_be_opposite');
    }
    if (assetFromSymbol(input.leftSymbol) !== assetFromSymbol(input.rightSymbol)
      || assetFromSymbol(input.leftSymbol) !== input.asset) {
      throw new Error('hedge_group_asset_mismatch');
    }
    const duplicate = this.database
      .prepare(
        'SELECT id FROM hedge_groups '
        + 'WHERE left_symbol IN (?, ?) OR right_symbol IN (?, ?) LIMIT 1',
      )
      .get(input.leftSymbol, input.rightSymbol, input.leftSymbol, input.rightSymbol) as
      { id: string } | undefined;
    if (duplicate) throw new Error('hedge_group_symbol_already_bound');
    const leftTarget = decimal(input.leftTargetQuantity);
    const rightTarget = decimal(input.rightTargetQuantity);
    if (!leftTarget.gt(0) || !rightTarget.gt(0)) {
      throw new Error('hedge_group_target_quantity_invalid');
    }
    const id = `HG-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
    this.database.prepare(`INSERT INTO hedge_groups
      (id, asset, left_symbol, right_symbol, left_direction, right_direction,
        left_target_quantity, right_target_quantity, created_at, source,
        source_strategy_id, status, auto_flatten_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', NULL, 'normal', 0)`).run(
      id,
      input.asset,
      input.leftSymbol,
      input.rightSymbol,
      input.leftDirection,
      input.rightDirection,
      leftTarget.toString(),
      rightTarget.toString(),
      new Date(this.now()).toISOString(),
    );
    return this.getGroup(id);
  }

  private groupExists(id: string): boolean {
    try {
      return this.database.prepare('SELECT 1 FROM hedge_groups WHERE id = ?').get(id) !== undefined;
    } catch {
      return false;
    }
  }

  /** The user's explicit unbind: the same exposure must not bring the group straight back. */
  unbindGroup(id: string): void {
    const group = this.listGroups().find((candidate) => candidate.id === id);
    const strategy = group?.sourceStrategyId
      ? (this.options.strategyRecords?.() ?? []).find((candidate) => candidate.id === group.sourceStrategyId)
      : undefined;
    this.database.transaction(() => {
      if (group?.sourceStrategyId && strategy) {
        this.database.prepare(`INSERT INTO leg_guard_dismissals (strategy_id, ledger, dismissed_at) VALUES (?, ?, ?)
          ON CONFLICT(strategy_id) DO UPDATE SET ledger = excluded.ledger, dismissed_at = excluded.dismissed_at`)
          .run(group.sourceStrategyId, ledgerKey(strategy), new Date(this.now()).toISOString());
      }
      this.removeGroup(id);
    })();
  }

  /** Forget everything remembered about a group's previous exposure. */
  private resetGroupState(id: string): void {
    this.mismatchSince.delete(id);
    this.confirmedSingleLeg.delete(id);
    const timer = this.graceTimers.get(id);
    if (timer) clearTimeout(timer);
    this.graceTimers.delete(id);
    this.lastAlertStatus.delete(id);
    this.flattenGaveUp.delete(id);
    this.clearPendingExternal(id);
    this.pendingLiquidations.delete(id);
    this.flattenDeferred.delete(id);
    this.expiredExternalWarnings.delete(id);
  }

  private removeGroup(id: string): void {
    this.database.prepare('DELETE FROM hedge_groups WHERE id = ?').run(id);
    this.resetGroupState(id);
    this.flattening.delete(id);
    this.latestEvaluation.delete(id);
    for (const listener of [...this.removedListeners]) {
      try { listener(id); } catch { /* isolated */ }
    }
  }

  setAutoFlatten(id: string, enabled: boolean): HedgeGroup {
    // A repeated "enable" is not a reset: only an explicit off → on clears a give-up, so a duplicate
    // request cannot restart a flatten while REST may still be behind the previous fill.
    if (enabled && this.getGroup(id).autoFlattenEnabled) return this.getGroup(id);
    this.database.prepare('UPDATE hedge_groups SET auto_flatten_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    this.flattenGaveUp.delete(id);
    const group = this.getGroup(id);
    if (enabled && group.status === 'single_leg') {
      const result = this.evaluateGroup(group, 'rest', null);
      if (result.dataAvailable
        && result.status === 'single_leg'
        && result.reason !== 'direction_mismatch') {
        this.enqueueGroupEffect(group, result);
      }
    }
    return group;
  }

  updateSettings(raw: unknown): LegGuardSettings {
    const parsed = LegGuardSettingsSchema.parse(raw);
    this.database.prepare(`UPDATE leg_guard_settings
      SET imbalance_pct = ?, grace_seconds = ?, adl_warn_rank = ?, maker_wait_seconds = ?,
        max_attempts = ?, updated_at = ?
      WHERE singleton = 1`).run(
      parsed.imbalancePct,
      parsed.graceSeconds,
      parsed.adlWarnRank,
      parsed.makerWaitSeconds,
      parsed.maxAttempts,
      new Date(this.now()).toISOString(),
    );
    // Re-check open mismatches right away so a changed grace period applies to them.
    for (const [groupId, timer] of [...this.graceTimers]) {
      clearTimeout(timer);
      this.graceTimers.delete(groupId);
      this.startGraceTimer(groupId, 0);
    }
    return parsed;
  }
  setStreamStatus(state: PrivateStreamState): void { this.streamState = state; }

  reconcile(
    positions: PortfolioFuturesPosition[],
    source: 'websocket' | 'rest' = 'rest',
    meta?: Partial<LegGuardSnapshotMeta>,
  ): HedgeGroup[] {
    this.positions = new Map(positions.map((position) => [position.symbol, normalizedPosition(position)]));
    this.snapshotMeta = {
      source,
      completeSnapshot: meta?.completeSnapshot ?? true,
      snapshotAt: meta?.snapshotAt ?? this.now(),
    };
    this.syncStrategyGroups();
    return this.evaluateAll(source);
  }

  ingestEvent(
    event: PrivateCrossExEvent,
    positions?: PortfolioFuturesPosition[],
    meta?: Partial<LegGuardSnapshotMeta>,
  ): void {
    const eventAt = this.now();
    const eventSymbol = typeof event.payload.symbol === 'string' ? event.payload.symbol : null;
    const beforeQuantity = eventSymbol ? this.positions.get(eventSymbol)?.quantity ?? null : null;
    if (event.channel === 'order') {
      const orderId = typeof event.payload.order_id === 'string' ? event.payload.order_id : null;
      const attribute = typeof event.payload.attribute === 'string' ? event.payload.attribute.toUpperCase() : null;
      const clientOrderId = typeof event.payload.text === 'string' ? event.payload.text : null;
      // Remember system attributes (LIQ/REDUCE/ADL) of orders this terminal did not place, so a
      // later usertrades push for the same order id can be classified precisely.
      if (orderId && attribute && !this.localOrder(orderId, clientOrderId, eventSymbol)) {
        if (this.orderAttributes.size > 5_000) this.orderAttributes.clear();
        this.orderAttributes.set(`${eventSymbol ?? ''}:${orderId}`, attribute);
      }
    }
    if (positions) {
      this.positions = new Map(positions.map((position) => [position.symbol, normalizedPosition(position)]));
      if (meta) {
        this.snapshotMeta = {
          source: meta.source ?? 'websocket',
          completeSnapshot: meta.completeSnapshot ?? this.snapshotMeta.completeSnapshot,
          snapshotAt: meta.snapshotAt ?? this.now(),
        };
      }
    }
    this.syncStrategyGroups();
    const eventReason = this.immediateReason(event);
    if (eventReason?.requiresRest) {
      for (const group of this.listGroups()) {
        if (group.leftSymbol === eventReason.symbol || group.rightSymbol === eventReason.symbol) {
          this.rememberPendingExternal(group.id, {
            reason: eventReason.reason,
            symbol: eventReason.symbol,
            eventAt,
            beforeQuantity,
          });
        }
      }
      // A small external reduction is still audited after REST confirms it; it must not be
      // escalated from the push alone.
      this.requestConfirmation(true);
    }
    if (eventReason?.immediate) {
      for (const group of this.listGroups()) {
        if (group.leftSymbol === eventReason.symbol || group.rightSymbol === eventReason.symbol) {
          this.pendingLiquidations.set(group.id, { reason: eventReason.reason, symbol: eventReason.symbol, orderId: eventReason.orderId });
        }
      }
      this.requestConfirmation(true);
    }
    this.evaluateAll('websocket', eventReason?.immediate ? eventReason : null);
  }

  getGroup(id: string): HedgeGroup {
    const row = this.database.prepare('SELECT * FROM hedge_groups WHERE id = ?').get(id) as GroupRow | undefined;
    if (!row) throw new Error('hedge_group_not_found');
    return groupFromRow(row);
  }

  private localOrder(
    orderId: string | null,
    clientOrderId: string | null,
    symbol: string | null,
  ): boolean {
    // Identity is scoped to the contract: an id from another market is never "ours". Without a
    // symbol the event cannot be scoped, so it is treated as external (fail closed).
    if (!symbol) return false;
    const rows = this.database.prepare(
      `SELECT id FROM execution_orders
       WHERE environment = 'live'
         AND symbol = ?
         AND (
           (? <> '' AND remote_order_id = ?)
           OR (? <> '' AND client_order_id = ?)
         )`,
    ).all(
      symbol, orderId ?? '', orderId ?? '', clientOrderId ?? '', clientOrderId ?? '',
    ) as Array<{ id: string }>;
    return rows.length > 0;
  }

  private immediateReason(event: PrivateCrossExEvent): {
    reason: string;
    symbol: string;
    orderId: string | null;
    immediate: boolean;
    requiresRest: boolean;
  } | null {
    const symbol = typeof event.payload.symbol === 'string' ? event.payload.symbol : '';
    if (!symbol) return null;
    if (event.channel === 'order') {
      const orderId = typeof event.payload.order_id === 'string' ? event.payload.order_id : null;
      const attribute = typeof event.payload.attribute === 'string' ? event.payload.attribute.toUpperCase() : '';
      const state = typeof event.payload.state === 'string' ? event.payload.state.toUpperCase() : '';
      const clientOrderId = typeof event.payload.text === 'string' ? event.payload.text : null;
      // Exchange system orders (LIQ/ADL/REDUCE) are only "ours" on an exact id match.
      if (this.localOrder(orderId, clientOrderId, symbol)) return null;
      const executed = decimal(typeof event.payload.executed_qty === 'string' ? event.payload.executed_qty : '0');
      const filled = state === 'FILLED'
        || state === 'PARTIALLY_FILLED'
        || executed.gt(0);
      return SPECIAL_ATTRIBUTES.has(attribute) && filled
        ? {
          reason: `CrossEx order attribute ${attribute}`,
          symbol,
          orderId,
          immediate: attribute === 'LIQ',
          requiresRest: attribute !== 'LIQ',
        }
        : null;
    }
    if (event.channel !== 'usertrades') return null;
    const orderId = typeof event.payload.order_id === 'string' ? event.payload.order_id : null;
    const clientOrderId = typeof event.payload.text === 'string' ? event.payload.text : null;
    const side = typeof event.payload.side === 'string' ? event.payload.side.toUpperCase() : null;
    const attribute = orderId ? this.orderAttributes.get(`${symbol}:${orderId}`) : undefined;
    if (this.localOrder(orderId, clientOrderId, symbol)) return null;
    if (attribute && SPECIAL_ATTRIBUTES.has(attribute)) {
      return {
        reason: `CrossEx order attribute ${attribute}`,
        symbol,
        orderId,
        immediate: attribute === 'LIQ',
        requiresRest: attribute !== 'LIQ',
      };
    }
    if (!side || !['BUY', 'SELL'].includes(side)) return null;
    const group = this.listGroups().find(
      (candidate) => candidate.leftSymbol === symbol || candidate.rightSymbol === symbol,
    );
    if (!group) return null;
    const direction = group.leftSymbol === symbol ? group.leftDirection : group.rightDirection;
    const reduceOnly = event.payload.reduce_only === true
      || event.payload.reduce_only === 'true'
      || event.payload.reduce_only === '1';
    return reduceOnly || directionForSide(side) !== direction
      ? {
        reason: 'External reduction fill not created by this terminal',
        symbol,
        orderId,
        immediate: false,
        requiresRest: true,
      }
      : null;
  }

  private evaluateGroup(
    group: HedgeGroup,
    source: 'websocket' | 'rest',
    event: { reason: string; symbol: string; orderId: string | null } | null,
    externalReason: string | null = null,
  ): LegGuardEvaluation {
    const left = this.positions.get(group.leftSymbol) ?? null;
    const right = this.positions.get(group.rightSymbol) ?? null;
    const settings = this.settings();
    const closing = this.closingSymbols();
    const opening = this.openingStrategyIds();
    const eventReason = event
      && (event.symbol === group.leftSymbol || event.symbol === group.rightSymbol)
      ? event.reason
      : null;
    return evaluateLegGuard({
      group,
      left,
      right,
      now: this.now(),
      mismatchSince: this.mismatchSince.get(group.id) ?? null,
      imbalancePct: settings.imbalancePct,
      graceSeconds: settings.graceSeconds,
      adlWarnRank: settings.adlWarnRank,
      streamHealthy: this.streamState === 'live',
      source,
      immediateReason: eventReason,
      externalReason,
      completeSnapshot: this.snapshotMeta.completeSnapshot,
      snapshotAt: this.snapshotMeta.snapshotAt,
      closingInProgress: closing.has(group.leftSymbol) || closing.has(group.rightSymbol),
      openingInProgress: group.sourceStrategyId !== null
        && opening.has(group.sourceStrategyId)
        && !this.openingExposureOverdue(group),
    });
  }

  private rememberPendingExternal(groupId: string, pending: PendingExternalReason): void {
    this.clearPendingExternal(groupId);
    this.pendingExternalReasons.set(groupId, pending);
    const timer = setTimeout(() => {
      if (this.pendingExternalReasons.get(groupId) !== pending) return;
      this.expirePendingExternal(groupId, pending, true);
    }, EXTERNAL_CONFIRMATION_TIMEOUT_MS);
    timer.unref?.();
    this.externalConfirmationTimers.set(groupId, timer);
  }

  private clearPendingExternal(groupId: string): void {
    this.pendingExternalReasons.delete(groupId);
    const timer = this.externalConfirmationTimers.get(groupId);
    if (timer) clearTimeout(timer);
    this.externalConfirmationTimers.delete(groupId);
  }

  private expirePendingExternal(groupId: string, pending: PendingExternalReason, recheck: boolean): void {
    if (this.pendingExternalReasons.get(groupId) !== pending) return;
    if (pending.confirmedDuringClose) return;
    this.clearPendingExternal(groupId);
    this.expiredExternalWarnings.add(groupId);
    this.audit('leg_guard_external_unconfirmed', {
      groupId,
      symbol: pending.symbol,
      eventAt: pending.eventAt,
    });
    if (recheck && this.groupExists(groupId)) {
      // Re-check with the real source of the current positions: push data must never be judged as REST.
      try { this.evaluateAll(this.snapshotMeta.source === 'rest' ? 'rest' : 'websocket'); } catch { /* The database may be closing. */ }
    }
  }

  private externalReductionConfirmed(pending: PendingExternalReason): boolean {
    if (pending.beforeQuantity === null) return false;
    const current = this.positions.get(pending.symbol);
    const currentQuantity = current ? decimal(current.quantity) : new Decimal(0);
    return currentQuantity.lt(decimal(pending.beforeQuantity));
  }

  private evaluateAll(
    source: 'websocket' | 'rest',
    event: { reason: string; symbol: string; orderId: string | null } | null = null,
  ): HedgeGroup[] {
    const evaluations: HedgeGroup[] = [];
    for (const group of this.listGroups()) {
      const pendingExternal = this.pendingExternalReasons.get(group.id) ?? null;
      let pendingUnconfirmed = pendingExternal !== null;
      let confirmedExternalReason: string | null = null;
      let expiredExternal = this.expiredExternalWarnings.delete(group.id);
      if (pendingExternal && source === 'rest') {
        if (!pendingExternal.confirmedDuringClose
          && this.now() - pendingExternal.eventAt >= EXTERNAL_CONFIRMATION_TIMEOUT_MS) {
          this.expirePendingExternal(group.id, pendingExternal, false);
          expiredExternal = true;
          pendingUnconfirmed = false;
        } else if (this.snapshotMeta.snapshotAt > pendingExternal.eventAt
          && this.externalReductionConfirmed(pendingExternal)) {
          pendingUnconfirmed = false;
          confirmedExternalReason = pendingExternal.reason;
        } else {
          this.requestConfirmation(true);
        }
      }
      const liquidation = this.pendingLiquidations.get(group.id) ?? null;
      let result = this.evaluateGroup(group, source, event ?? liquidation, confirmedExternalReason);
      if (result.dataAvailable) this.pendingLiquidations.delete(group.id);
      // An unconfirmed non-LIQ event may only raise a calm group to warning. It must never downgrade
      // a single leg the normal rules already found (e.g. the position push arrived before the event,
      // so the stored pre-event quantity can no longer show the reduction).
      if (result.dataAvailable && (pendingUnconfirmed || expiredExternal) && result.status === 'normal') {
        result = {
          ...result,
          status: 'warning',
          reason: expiredExternal ? EXTERNAL_UNCONFIRMED : AWAITING_CONFIRMATION,
          mismatchSince: null,
        };
      }
      if (result.dataAvailable && result.status === 'single_leg') {
        this.confirmedSingleLeg.set(group.id, result);
      } else if (result.dataAvailable) {
        const confirmed = this.confirmedSingleLeg.get(group.id);
        // Only a complete REST snapshot with balanced legs ends a confirmed single leg. A push, a timer
        // re-check of an older snapshot, or a deliberate close in progress keeps it single.
        const restBalanced = source === 'rest' && result.mismatchSince === null && result.reason !== 'closing_in_progress';
        if (confirmed && restBalanced) {
          this.confirmedSingleLeg.delete(group.id);
        } else if (confirmed) {
          result = {
            ...result,
            status: 'single_leg',
            reason: confirmed.reason,
            mismatchSince: confirmed.mismatchSince ?? result.mismatchSince ?? this.now(),
          };
        }
      }
      if (result.mismatchSince === null) {
        this.mismatchSince.delete(group.id);
      } else {
        this.mismatchSince.set(group.id, result.mismatchSince);
      }
      if (result.dataAvailable) this.scheduleGraceCheck(group.id, result);
      if (result.dataAvailable) {
        if (result.status === 'normal') this.flattenGaveUp.delete(group.id);
        this.database.prepare('UPDATE hedge_groups SET status = ? WHERE id = ?').run(result.status, group.id);
      }
      const status = result.dataAvailable ? result.status : group.status as HedgeGroupStatus;
      const updated = {
        ...group,
        status,
        leftQuantity: result.leftQuantity,
        rightQuantity: result.rightQuantity,
        differencePct: result.differencePct,
        reason: result.reason,
      } satisfies HedgeGroup;
      evaluations.push(updated);
      if (result.dataAvailable) this.latestEvaluation.set(group.id, updated);
      if (source === 'rest' && result.dataAvailable && confirmedExternalReason && pendingExternal) {
        if (result.reason === 'closing_in_progress' || (result.status === 'normal' && this.closingSymbols().has(pendingExternal.symbol))) {
          // A deliberate close hides the evidence for now; keep it (no expiry) and judge it after the close.
          pendingExternal.confirmedDuringClose = true;
        } else {
          this.clearPendingExternal(group.id);
        }
      }
      if (expiredExternal && result.dataAvailable) {
        this.expiredExternalWarnings.delete(group.id);
      }
      if (result.dataAvailable && source === 'websocket' && result.mismatchSince !== null) this.requestConfirmation();
      for (const listener of [...this.listeners]) listener(updated);
      if (!result.dataAvailable) continue;
      if (result.status !== 'single_leg') this.flattenDeferred.delete(group.id);
      if (result.status === this.lastAlertStatus.get(group.id)) {
        // The alert is not repeated, but a flatten held back while the stream was down or the
        // terminal was locked is retried as soon as both are back.
        if (result.status === 'single_leg'
          && this.flattenDeferred.has(group.id)
          && this.streamState === 'live'
          && this.snapshotMeta.completeSnapshot
          && this.options.tradingSession?.liveTradingEnabled
          && !this.groupQueues.has(group.id)) {
          this.flattenDeferred.delete(group.id);
          this.enqueueGroupEffect(group, result);
        }
        continue;
      }
      this.lastAlertStatus.set(group.id, result.status);
      const alert = {
        ...result,
        groupId: group.id,
        asset: group.asset,
        sourceStrategyId: group.sourceStrategyId,
        createdAt: new Date(this.now()).toISOString(),
      };
      this.notifyAlert(alert);
      if (result.status === 'single_leg') this.enqueueGroupEffect(group, result);
    }
    return evaluations;
  }

  private scheduleGraceCheck(groupId: string, result: LegGuardEvaluation): void {
    // Only an open mismatch needs a timed re-check. A confirmed single leg keeps being re-checked so a
    // recovery is noticed on a quiet stream; balanced legs (including ADL warnings) never poll.
    const openMismatch = result.mismatchSince !== null
      && (result.status === 'single_leg' || result.reason === AWAITING_CONFIRMATION
        || decimal(result.differencePct).gt(decimal(this.settings().imbalancePct)));
    if (!openMismatch || result.mismatchSince === null) {
      const timer = this.graceTimers.get(groupId);
      if (timer) clearTimeout(timer);
      this.graceTimers.delete(groupId);
      return;
    }
    if (this.graceTimers.has(groupId)) return;
    if (result.status === 'single_leg') {
      this.startGraceTimer(groupId, GRACE_RECHECK_INTERVAL_MS);
      return;
    }
    const graceEnd = result.mismatchSince + this.settings().graceSeconds * 1_000;
    const untilGraceEnd = graceEnd - this.now();
    // First check right after grace ends; once past grace, keep checking every GRACE_RECHECK_INTERVAL_MS.
    const delay = untilGraceEnd > 0 ? untilGraceEnd + GRACE_CHECK_MIN_DELAY_MS : GRACE_RECHECK_INTERVAL_MS;
    this.startGraceTimer(groupId, delay);
  }

  private startGraceTimer(groupId: string, delay: number): void {
    const timer = setTimeout(() => {
      this.graceTimers.delete(groupId);
      try {
        // Ask REST to confirm, then re-evaluate so a quiet stream cannot stall the grace period.
        this.requestConfirmation(true);
        if (this.mismatchSince.has(groupId)) this.evaluateAll('websocket');
      } catch { /* The service or database may have been closed. */ }
      // Keep retrying while the problem is unresolved, even if data was unavailable this time.
      const stillOpen = this.mismatchSince.has(groupId) || this.confirmedSingleLeg.has(groupId);
      if (stillOpen && !this.graceTimers.has(groupId) && this.groupExists(groupId)) {
        this.startGraceTimer(groupId, GRACE_RECHECK_INTERVAL_MS);
      }
    }, delay);
    timer.unref?.();
    this.graceTimers.set(groupId, timer);
  }

  private requestConfirmation(force = false): void {
    const now = this.now();
    if (!force && now - this.lastConfirmationRequestAt < CONFIRMATION_REQUEST_INTERVAL_MS) return;
    this.lastConfirmationRequestAt = now;
    try { this.options.onConfirmationNeeded?.(); } catch { /* isolated */ }
  }

  private notifyAlert(event: LegGuardAlertEvent): void {
    try {
      const pending = this.options.onLegAlert?.(event);
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        (pending as Promise<void>).catch(() => undefined);
      }
    } catch { /* isolated */ }
    try {
      const group = this.getGroup(event.groupId);
      const update = {
        ...group,
        status: event.status,
        leftQuantity: event.leftQuantity,
        rightQuantity: event.rightQuantity,
        differencePct: event.differencePct,
        reason: event.reason,
      } satisfies HedgeGroup;
      for (const listener of [...this.listeners]) listener(update);
    } catch { /* The group may have been unbound while an async flatten completed. */ }
  }

  private alertFor(
    group: HedgeGroup,
    reason: string,
    evaluation?: LegGuardEvaluation,
  ): LegGuardAlertEvent {
    const left = this.positions.get(group.leftSymbol) ?? null;
    const right = this.positions.get(group.rightSymbol) ?? null;
    const leftNotional = positionNotional(left);
    const rightNotional = positionNotional(right);
    const maximum = Decimal.max(leftNotional, rightNotional);
    const differencePct = maximum.gt(0)
      ? leftNotional.minus(rightNotional).abs().div(maximum).mul(100).toString()
      : '0';
    return {
      groupId: group.id,
      asset: group.asset,
      sourceStrategyId: group.sourceStrategyId,
      status: 'single_leg',
      leftQuantity: evaluation?.leftQuantity ?? left?.quantity ?? '0',
      rightQuantity: evaluation?.rightQuantity ?? right?.quantity ?? '0',
      leftNotional: evaluation?.leftNotional ?? leftNotional.toString(),
      rightNotional: evaluation?.rightNotional ?? rightNotional.toString(),
      differencePct: evaluation?.differencePct ?? differencePct,
      reason,
      mismatchSince: evaluation?.mismatchSince ?? null,
      dataAvailable: true,
      createdAt: new Date(this.now()).toISOString(),
    };
  }
  private audit(event: string, details: Record<string, unknown>): void {
    try {
      const pending = this.options.onAudit?.(event, details);
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        (pending as Promise<void>).catch(() => undefined);
      }
    } catch { /* isolated */ }
  }

  private enqueueGroupEffect(group: HedgeGroup, result: LegGuardEvaluation): void {
    const previous = this.groupQueues.get(group.id) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await this.pauseSourceStrategy(group, result.reason ?? 'Single-leg exposure detected');
      } catch (error) {
        this.audit('leg_guard_pause_failed', {
          groupId: group.id,
          reason: String(error),
        });
      }
      if (result.reason === 'direction_mismatch') return;
      try {
        await this.autoFlatten(group);
      } catch (error) {
        this.audit('leg_guard_flatten_failed', {
          groupId: group.id,
          reason: String(error),
        });
      }
    }).catch((error) => {
      this.audit('leg_guard_flatten_failed', {
        groupId: group.id,
        reason: String(error),
      });
    }).finally(() => {
      if (this.groupQueues.get(group.id) === next) this.groupQueues.delete(group.id);
    });
    this.groupQueues.set(group.id, next);
  }

  private async pauseSourceStrategy(group: HedgeGroup, reason: string): Promise<void> {
    if (!group.sourceStrategyId || !this.options.onStrategyPause) return;
    try { await this.options.onStrategyPause(group.sourceStrategyId, `Leg guard: ${reason}`); }
    catch (error) {
      this.audit('leg_guard_pause_failed', {
        groupId: group.id,
        sourceStrategyId: group.sourceStrategyId,
        reason: String(error),
      });
      this.notifyAlert(this.alertFor(group, 'leg_guard_pause_failed'));
      throw error;
    }
  }

  private async latestPositions(): Promise<void> {
    if (!this.options.refreshPositions) return;
    const refreshed = await this.options.refreshPositions();
    // Never size a flatten order from a projection we could not refresh.
    if (!refreshed) throw new Error('leg_guard_position_refresh_unavailable');
    this.positions = new Map(refreshed.map((position) => [position.symbol, normalizedPosition(position)]));
    this.snapshotMeta = { source: 'rest', completeSnapshot: true, snapshotAt: this.now() };
  }

  private flattenPlan(group: HedgeGroup): FlattenPlanResult {
    const left = this.positions.get(group.leftSymbol) ?? this.missingPosition(group.leftSymbol, group.leftDirection);
    const right = this.positions.get(group.rightSymbol)
      ?? this.missingPosition(group.rightSymbol, group.rightDirection);
    if (!left || !right) return { blocked: 'flatten_data_unavailable' };
    if (left.direction !== group.leftDirection || right.direction !== group.rightDirection) {
      return { blocked: 'direction_mismatch' };
    }
    const leftActual = decimal(left.quantity);
    const rightActual = decimal(right.quantity);
    const leftTarget = decimal(group.leftTargetQuantity);
    const rightTarget = decimal(group.rightTargetQuantity);
    if (!leftTarget.gt(0) || !rightTarget.gt(0)) return { blocked: 'flatten_size_unavailable' };
    const ratio = rightTarget.div(leftTarget);
    const residualLeft = leftActual.minus(rightActual.div(ratio));
    const residualRight = rightActual.minus(leftActual.mul(ratio));
    const residual = residualLeft.gt(0)
      ? { position: left, amount: residualLeft, direction: group.leftDirection }
      : residualRight.gt(0)
        ? { position: right, amount: residualRight, direction: group.rightDirection }
        : null;
    if (!residual) return { balanced: true };
    if (this.exceedsOpeningFills(group, residual.position)) {
      return { blocked: 'flatten_size_unavailable' };
    }
    const market = this.options.marketData?.(residual.position.symbol);
    const side = residual.direction === 'LONG' ? 'SELL' : 'BUY';
    const fallback = residual.position.markPrice;
    const price = side === 'SELL'
      ? market?.bestAsk ?? market?.markPrice ?? fallback
      : market?.bestBid ?? market?.markPrice ?? fallback;
    if (!price || !decimal(price).gt(0)) return { blocked: 'flatten_price_unavailable' };
    return {
      plan: {
        symbol: residual.position.symbol,
        direction: residual.direction,
        side,
        amount: Decimal.min(residual.amount, decimal(residual.position.quantity)),
        price,
      },
    };
  }

  /**
   * When the opening itself left one leg ahead, a leg larger than the strategy's own fills includes
   * a position the user already held, which must never be reduced automatically.
   */
  private exceedsOpeningFills(group: HedgeGroup, position: LegGuardPosition): boolean {
    if (!group.sourceStrategyId) return false;
    const strategy = (this.options.strategyRecords?.() ?? []).find((candidate) => candidate.id === group.sourceStrategyId);
    if (!strategy) return false;
    const { left, right } = ledgerOf(strategy);
    const larger = Decimal.max(left, right);
    const surplus = left.minus(right).abs();
    if (!larger.gt(0) || surplus.div(larger).mul(100).lte(decimal(this.settings().imbalancePct))) return false;
    return decimal(position.quantity).gt(position.symbol === group.leftSymbol ? left : right);
  }

  private missingPosition(
    symbol: string,
    direction: HedgeGroupDirection,
  ): LegGuardPosition | null {
    if (!this.snapshotMeta.completeSnapshot) return null;
    return { symbol, direction, quantity: '0', notional: '0' };
  }

  private roundedAmount(symbol: string, amount: Decimal): Decimal | null {
    const row = this.database
      .prepare('SELECT lot_size, min_size FROM crossex_instruments WHERE symbol = ?')
      .get(symbol) as { lot_size: string | null; min_size: string | null } | undefined;
    if (!row || !row.lot_size || !row.min_size) return null;
    const step = decimal(row.lot_size);
    const minimum = decimal(row.min_size);
    if (!step.gt(0) || !minimum.gt(0)) return null;
    const rounded = amount.div(step).floor().mul(step);
    return rounded.gte(minimum) ? rounded : null;
  }

  /** Wait for an order to be terminal; null when that cannot be proven in time. */
  private async settle(order: FlattenOrder, timeoutMs: number): Promise<FlattenOrder | null> {
    if (isTerminalOrderState(order.state)) return order;
    const runtime = this.options.runtime;
    if (!runtime?.awaitTerminalOrder) return null;
    try {
      const settled = await runtime.awaitTerminalOrder(order.id, timeoutMs);
      return isTerminalOrderState(settled.state) ? settled : null;
    } catch {
      return null;
    }
  }

  /**
   * Cancel a resting maker order and prove its final state. A cancel can fail because the order
   * already filled; that is a success, so the final state is always read back before deciding.
   */
  private async cancelAndSettle(order: FlattenOrder): Promise<FlattenOrder | null> {
    const runtime = this.options.runtime;
    if (!runtime?.cancelOrder) return null;
    let cancelResult: unknown = null;
    try {
      cancelResult = await runtime.cancelOrder(order.id);
    } catch (error) {
      this.audit('leg_guard_flatten_cancel_rejected', { orderId: order.id, reason: String(error) });
    }
    const candidate = cancelResult && typeof cancelResult === 'object'
      ? cancelResult as Partial<FlattenOrder>
      : null;
    if (candidate?.state && isTerminalOrderState(candidate.state)) {
      return { id: order.id, state: candidate.state, executedQuantity: candidate.executedQuantity };
    }
    return this.settle({ ...order, state: candidate?.state ?? order.state }, ORDER_SETTLE_TIMEOUT_MS);
  }

  private async confirmFlattenExecution(
    target: LockedFlattenTarget,
    executedQuantity: Decimal,
    previouslyExecuted: Decimal,
  ): Promise<boolean> {
    if (!executedQuantity.gt(0)) return true;
    const expectedReduction = previouslyExecuted.plus(executedQuantity);
    if (!this.options.refreshPositions) return false;
    for (let poll = 0; poll < POSITION_REFRESH_MAX_POLLS; poll += 1) {
      try {
        await this.latestPositions();
      } catch {
        return false;
      }
      const position = this.positions.get(target.symbol);
      const currentQuantity = position && position.direction === target.direction
        ? decimal(position.quantity)
        : new Decimal(0);
      const observedReduction = target.initialQuantity.minus(currentQuantity);
      if (observedReduction.gte(expectedReduction)) return true;
      if (poll + 1 < POSITION_REFRESH_MAX_POLLS) await delay(POSITION_REFRESH_POLL_MS);
    }
    return false;
  }

  /** Fail closed: no flatten order while the private stream is down or the snapshot is incomplete. */
  private flattenStreamReady(group: HedgeGroup, attempt: number): boolean {
    if (this.streamState === 'live' && this.snapshotMeta.completeSnapshot) return true;
    this.audit('leg_guard_flatten_data_unavailable', { groupId: group.id, attempt: attempt + 1, stream: this.streamState });
    this.notifyAlert(this.alertFor(group, 'flatten_data_unavailable'));
    return false;
  }

  /**
   * A completed flatten order still has to show up in a fresh REST snapshot before the run ends;
   * otherwise a re-trigger could plan from stale positions and send a second order. If it never
   * shows up, give up until the user resets (no further orders).
   */
  private async finishFlatten(
    group: HedgeGroup,
    target: LockedFlattenTarget,
    order: FlattenOrder,
    amount: Decimal,
    previouslyExecuted: Decimal,
  ): Promise<void> {
    const reported = decimal(order.executedQuantity);
    const executed = order.state === 'FILLED' && !reported.gt(0) ? amount : reported;
    if (previouslyExecuted.plus(executed).gt(target.initialResidual)
      || !await this.confirmFlattenExecution(target, executed, previouslyExecuted)) {
      this.audit('leg_guard_flatten_order_unresolved', { groupId: group.id, orderId: order.id });
      this.flattenGaveUp.add(group.id);
      this.notifyAlert(this.alertFor(group, 'flatten_order_unresolved'));
    }
  }

  private async autoFlatten(initialGroup: HedgeGroup): Promise<void> {
    if (!this.options.runtime || !this.options.tradingSession) return;
    const groupId = initialGroup.id;
    if (this.flattening.has(groupId) || this.flattenGaveUp.has(groupId)) return;
    this.flattening.add(groupId);
    try {
      const settings = this.settings();
      let target: LockedFlattenTarget | null = null;
      let cumulativeExecuted = new Decimal(0);
      for (let attempt = 0; attempt < settings.maxAttempts; attempt += 1) {
        const group = this.getGroup(groupId);
        if (!group.autoFlattenEnabled) return;
        if (!this.options.tradingSession.liveTradingEnabled || !this.flattenStreamReady(group, attempt)) {
          if (attempt === 0) this.flattenDeferred.add(groupId);
          return;
        }
        await this.latestPositions();
        if (!target) {
          const planned = this.flattenPlan(group);
          if ('balanced' in planned) {
            this.audit('leg_guard_flatten_not_needed', { groupId, attempt: attempt + 1 });
            return;
          }
          if ('blocked' in planned) {
            this.audit(`leg_guard_${planned.blocked}`, { groupId, attempt: attempt + 1 });
            this.notifyAlert(this.alertFor(group, planned.blocked));
            return;
          }
          target = {
            symbol: planned.plan.symbol,
            direction: planned.plan.direction,
            side: planned.plan.side,
            price: planned.plan.price,
            initialResidual: planned.plan.amount,
            initialQuantity: decimal(this.positions.get(planned.plan.symbol)?.quantity),
          };
        }
        const current = this.positions.get(target.symbol);
        if (current && current.direction !== target.direction) {
          this.audit('leg_guard_direction_mismatch', { groupId, attempt: attempt + 1, symbol: target.symbol });
          this.notifyAlert(this.alertFor(group, 'direction_mismatch'));
          return;
        }
        const remaining = target.initialResidual.minus(cumulativeExecuted);
        const available = current ? decimal(current.quantity) : new Decimal(0);
        const requested = Decimal.min(remaining, available);
        if (!requested.gt(0)) {
          this.audit('leg_guard_flatten_not_needed', { groupId, attempt: attempt + 1 });
          return;
        }
        const amount = this.roundedAmount(target.symbol, requested);
        if (!amount) {
          this.audit('leg_guard_flatten_size_unavailable', {
            groupId,
            symbol: target.symbol,
            requested: requested.toString(),
          });
          this.notifyAlert(this.alertFor(group, 'flatten_size_unavailable'));
          return;
        }
        if (!this.options.tradingSession.liveTradingEnabled || !this.getGroup(groupId).autoFlattenEnabled) return;
        if (!this.flattenStreamReady(group, attempt)) {
          // Earlier fills were already confirmed on REST, so a later retry plans from fresh positions.
          this.flattenDeferred.add(groupId);
          return;
        }
        const maker = attempt === 0;
        const raw = {
          symbol: target.symbol,
          side: target.side,
          type: maker ? 'LIMIT' : 'MARKET',
          timeInForce: maker ? 'POC' : 'IOC',
          quantity: amount.toString(),
          ...(maker ? { price: target.price } : {}),
          reduceOnly: true,
          positionSide: target.direction,
        };
        // Deliberately NOT riskReducing: the runtime then re-checks live mode at submit time and
        // refuses the order if trading was locked after the checks above.
        const metadata: PlaceOrderMetadata = {
          strategyId: `LEG-GUARD-${groupId}`,
          strategyLeg: target.direction === group.leftDirection ? 'left' : 'right',
        };
        // Order fence: never stack a flatten on top of any order still open on this symbol (an
        // earlier flatten, a strategy order, or one left over from before a restart).
        const openOnSymbol = this.options.runtime.listOpenOrders?.()
          .filter((open) => open.symbol === target!.symbol) ?? [];
        if (openOnSymbol.length > 0) {
          this.audit('leg_guard_flatten_open_order_exists', {
            groupId,
            symbol: target.symbol,
            orderIds: openOnSymbol.map((open) => open.id),
          });
          this.notifyAlert(this.alertFor(group, 'flatten_open_order_exists'));
          return;
        }
        this.audit('leg_guard_flatten_order_submitted', {
          groupId,
          attempt: attempt + 1,
          symbol: target.symbol,
          side: target.side,
          type: raw.type,
          quantity: raw.quantity,
        });
        let order: FlattenOrder;
        try { order = await this.options.runtime.createOrder(raw, metadata); }
        catch (error) {
          this.audit('leg_guard_flatten_failed', {
            groupId,
            reason: String(error),
            attempt: attempt + 1,
          });
          this.notifyAlert(this.alertFor(group, 'flatten_failed'));
          return;
        }
        this.audit('leg_guard_flatten_order_result', {
          groupId,
          orderId: order.id,
          state: order.state,
          executedQuantity: order.executedQuantity ?? '0',
          requestedQuantity: amount.toString(),
        });
        if (order.state === 'FILLED' || decimal(order.executedQuantity).gte(amount)) {
          await this.finishFlatten(group, target, order, amount, cumulativeExecuted);
          return;
        }
        if (!maker) {
          // A taker order must be terminal before the next attempt: positions refreshed while it
          // is still in flight would not include its fill and the next order could over-reduce.
          const takerSettled = await this.settle(order, ORDER_SETTLE_TIMEOUT_MS);
          if (!takerSettled) {
            this.audit('leg_guard_flatten_order_unresolved', { groupId, orderId: order.id });
            this.flattenGaveUp.add(groupId);
            this.notifyAlert(this.alertFor(group, 'flatten_order_unresolved'));
            return;
          }
          if (takerSettled.state === 'FILLED' || decimal(takerSettled.executedQuantity).gte(amount)) {
            await this.finishFlatten(group, target, takerSettled, amount, cumulativeExecuted);
            return;
          }
          const executed = decimal(takerSettled.executedQuantity);
          if (cumulativeExecuted.plus(executed).gt(target.initialResidual)
            || !await this.confirmFlattenExecution(target, executed, cumulativeExecuted)) {
            this.audit('leg_guard_flatten_order_unresolved', { groupId, orderId: order.id });
            this.flattenGaveUp.add(groupId);
            this.notifyAlert(this.alertFor(group, 'flatten_order_unresolved'));
            return;
          }
          cumulativeExecuted = cumulativeExecuted.plus(executed);
          continue;
        }
        const wait = settings.makerWaitSeconds * 1_000;
        await delay(wait);
        this.audit('leg_guard_flatten_wait_complete', { groupId, orderId: order.id });
        const stillAllowed = this.options.tradingSession.liveTradingEnabled
          && this.getGroup(groupId).autoFlattenEnabled;
        const settled = await this.cancelAndSettle(order);
        if (!stillAllowed) {
          this.audit('leg_guard_flatten_cancelled', {
            groupId,
            orderId: order.id,
            reason: 'trading_locked',
            settled: settled?.state ?? 'unresolved',
          });
          return;
        }
        if (!settled) {
          this.audit('leg_guard_flatten_order_unresolved', {
            groupId,
            orderId: order.id,
          });
          this.flattenGaveUp.add(groupId);
          this.notifyAlert(this.alertFor(group, 'flatten_order_unresolved'));
          return;
        }
        if (settled.state === 'FILLED' || decimal(settled.executedQuantity).gte(amount)) {
          await this.finishFlatten(group, target, settled, amount, cumulativeExecuted);
          return;
        }
        const executed = decimal(settled.executedQuantity);
        if (cumulativeExecuted.plus(executed).gt(target.initialResidual)
          || !await this.confirmFlattenExecution(target, executed, cumulativeExecuted)) {
          this.audit('leg_guard_flatten_order_unresolved', { groupId, orderId: order.id });
          this.flattenGaveUp.add(groupId);
          this.notifyAlert(this.alertFor(group, 'flatten_order_unresolved'));
          return;
        }
        cumulativeExecuted = cumulativeExecuted.plus(executed);
      }
      this.flattenGaveUp.add(groupId);
      this.audit('leg_guard_flatten_gave_up', {
        groupId,
        maxAttempts: this.settings().maxAttempts,
      });
      this.notifyAlert(this.alertFor(initialGroup, 'flatten_gave_up'));
    } finally { this.flattening.delete(groupId); }
  }

  /** Symbols touched by a running reduce-only / timed-close strategy: an intentional close. */
  private closingSymbols(): Set<string> {
    const symbols = new Set<string>();
    for (const strategy of this.options.strategyRecords?.() ?? []) {
      if (strategy.status !== 'RUNNING') continue;
      // A close that stopped making progress no longer hides a real single leg.
      if (!this.recentlyProgressed(strategy)) continue;
      const config = strategy.config as Record<string, unknown> | undefined;
      if (!config) continue;
      const closePlan = config.closePlan as { targets?: Array<{ symbol?: unknown }> } | undefined;
      for (const target of closePlan?.targets ?? []) {
        if (typeof target.symbol === 'string') symbols.add(target.symbol);
      }
      if (config.reduceOnly === true) {
        try {
          const legs = legsOf(config as unknown as CreateStrategyInput);
          symbols.add(legs.left.symbol);
          symbols.add(legs.right.symbol);
        } catch { /* malformed legacy config: ignore */ }
      }
    }
    return symbols;
  }

  /** Symbols touched by a running opening pair strategy during its maker/taker fill window. */
  private recentlyProgressed(strategy: Record<string, unknown>): boolean {
    const updatedAt = typeof strategy.updatedAt === 'string' ? Date.parse(strategy.updatedAt) : Number.NaN;
    return Number.isFinite(updatedAt) && this.now() - updatedAt <= OPENING_PROGRESS_WINDOW_MS;
  }

  /** Ids of opening pair strategies still filling. Only the group they created gets the bypass. */
  private openingStrategyIds(): Set<string> {
    const ids = new Set<string>();
    for (const strategy of this.options.strategyRecords?.() ?? []) {
      if (typeof strategy.id === 'string' && this.openingSymbolsOf(strategy).length > 0) ids.add(strategy.id);
    }
    return ids;
  }

  private openingSymbolsOf(strategy: Record<string, unknown>): string[] {
    if (strategy.status !== 'RUNNING') return [];
    // Bounded: a strategy that stopped making progress no longer hides a real single leg.
    if (!this.recentlyProgressed(strategy)) return [];
    const config = strategy.config as Record<string, unknown> | undefined;
    if (!config
      || config.closePlan
      || config.reduceOnly === true
      || config.kind !== 'position'
      || typeof config.leftSide !== 'string'
      || typeof config.rightSide !== 'string') return [];
    try {
      const legs = legsOf(config as unknown as CreateStrategyInput);
      return [legs.left.symbol, legs.right.symbol];
    } catch {
      return []; // malformed legacy config: ignore
    }
  }

  /** True once a filling pair has stayed unbalanced too long by an amount that could have been hedged. */
  private openingExposureOverdue(group: HedgeGroup): boolean {
    const since = this.mismatchSince.get(group.id);
    if (since === undefined || this.now() - since <= OPENING_PROGRESS_WINDOW_MS) return false;
    const left = decimal(this.positions.get(group.leftSymbol)?.quantity);
    const right = decimal(this.positions.get(group.rightSymbol)?.quantity);
    const leftLags = left.lt(right);
    // Judge by the strategy's own fills: if they are hedged and the smaller leg still holds all of
    // them, the difference is a position the user already had, not a reason to pause the opening.
    const strategy = (this.options.strategyRecords?.() ?? []).find((candidate) => candidate.id === group.sourceStrategyId);
    if (strategy) {
      const filled = ledgerOf(strategy);
      const [own, other] = leftLags ? [filled.left, filled.right] : [filled.right, filled.left];
      const hedged = other.minus(own).lte(other.mul(decimal(this.settings().imbalancePct)).div(100));
      if (hedged && (leftLags ? left : right).gte(own)) return false;
    }
    // Dust below the lagging venue's minimum is carried into the next clip by the strategy engine.
    return this.hedgeable(leftLags ? group.leftSymbol : group.rightSymbol, left.minus(right).abs());
  }

  /** Whether the venue would accept an order of this size. Unknown constraints count as yes (fail safe). */
  private hedgeable(laggingSymbol: string, quantity: Decimal): boolean {
    const row = this.database.prepare('SELECT min_size, min_notional FROM crossex_instruments WHERE symbol = ?')
      .get(laggingSymbol) as { min_size: string | null; min_notional: string | null } | undefined;
    if (!row) return true;
    if (row.min_size && quantity.lt(decimal(row.min_size))) return false;
    if (!row.min_notional) return true;
    const market = this.options.marketData?.(laggingSymbol);
    const price = decimal(market?.markPrice ?? this.positions.get(laggingSymbol)?.markPrice);
    return !price.gt(0) || quantity.mul(price).gte(decimal(row.min_notional));
  }

  /**
   * The strategy's own fills left one leg larger than the other, and the account still holds it.
   * This covers the window before the second leg exists, and an opening that was paused or stopped
   * (for example after the engine gave up hedging) before both legs were ever seen together.
   */
  private openedSingleLeg(strategy: Record<string, unknown>, pair: StrategyPair): boolean {
    const config = strategy.config as Record<string, unknown>;
    if (config.kind !== 'position') return false;
    const filled = ledgerOf(strategy);
    if (strategy.status !== 'RUNNING') {
      if (!ENDED_OPENING_STATUSES.has(String(strategy.status))) return false;
      const updatedAt = Date.parse(String(strategy.updatedAt));
      const recent = Number.isFinite(updatedAt) && this.now() - updatedAt <= ENDED_OPENING_WINDOW_MS;
      if (!recent && !(decimal(this.positions.get(pair.leftSymbol)?.quantity).eq(filled.left)
        && decimal(this.positions.get(pair.rightSymbol)?.quantity).eq(filled.right))) return false;
    }
    const larger = Decimal.max(filled.left, filled.right);
    const excess = filled.left.minus(filled.right).abs();
    if (!larger.gt(0) || excess.div(larger).mul(100).lte(decimal(this.settings().imbalancePct))) return false;
    const leftLeads = filled.left.gt(filled.right);
    const leading = this.positions.get(leftLeads ? pair.leftSymbol : pair.rightSymbol);
    const lagging = this.positions.get(leftLeads ? pair.rightSymbol : pair.leftSymbol);
    const leadingDirection = leftLeads ? pair.leftDirection : pair.rightDirection;
    const laggingDirection = leftLeads ? pair.rightDirection : pair.leftDirection;
    // A missing or opposite position means the filled leg is already gone; this is not our exposure.
    if (!leading || !decimal(leading.quantity).gt(0) || leading.direction !== leadingDirection) return false;
    if (lagging && decimal(lagging.quantity).gt(0) && lagging.direction !== laggingDirection) return false;
    return this.hedgeable(leftLeads ? pair.rightSymbol : pair.leftSymbol, excess);
  }

  private dismissed(strategy: Record<string, unknown>): boolean {
    const row = this.database.prepare('SELECT ledger FROM leg_guard_dismissals WHERE strategy_id = ?')
      .get(strategy.id) as { ledger: string } | undefined;
    return row !== undefined && row.ledger === ledgerKey(strategy);
  }

  /**
   * Groups outlive their strategy, so an earlier trade on the same contract can occupy a symbol.
   * Such a group is only replaceable when its strategy no longer trades and this strategy's own
   * fills account for every position on the symbols involved, i.e. the old hedge is gone.
   */
  private staleGroup(
    group: HedgeGroup,
    pair: StrategyPair,
    strategy: Record<string, unknown>,
    strategies: Array<Record<string, unknown>>,
  ): boolean {
    if (group.source !== 'strategy' || this.flattening.has(group.id) || this.groupQueues.has(group.id)) return false;
    const owner = strategies.find((candidate) => candidate.id === group.sourceStrategyId);
    if (owner && ENGINE_OWNED_STATUSES.has(String(owner.status))) return false;
    // Only a newer trade replaces an older one; otherwise two ended strategies with equal fills would
    // take the group from each other on every snapshot and no grace period could ever finish.
    const ownedSince = Date.parse(String(owner ? owner.createdAt : group.createdAt));
    if (!(Date.parse(String(strategy.createdAt)) > ownedSince)) return false;
    const filled = ledgerOf(strategy);
    return [pair.leftSymbol, pair.rightSymbol, group.leftSymbol, group.rightSymbol].every((symbol) => {
      const own = symbol === pair.leftSymbol ? filled.left : symbol === pair.rightSymbol ? filled.right : new Decimal(0);
      return decimal(this.positions.get(symbol)?.quantity).lte(own);
    });
  }

  private syncStrategyGroups(): void {
    if (!this.snapshotMeta.completeSnapshot) return;
    const strategies = this.options.strategyRecords?.() ?? [];
    for (const strategy of strategies) {
      const pair = strategyPair(strategy);
      if (!pair) continue;
      const bothLegs = strategy.status === 'RUNNING'
        && decimal(this.positions.get(pair.leftSymbol)?.quantity).gt(0)
        && decimal(this.positions.get(pair.rightSymbol)?.quantity).gt(0);
      if (!bothLegs && !this.openedSingleLeg(strategy, pair)) continue;
      const existing = this.listGroups().filter((group) => group.sourceStrategyId === strategy.id
        || [group.leftSymbol, group.rightSymbol].some((symbol) => symbol === pair.leftSymbol || symbol === pair.rightSymbol));
      if (existing.some((group) => group.sourceStrategyId === strategy.id)) continue;
      if (!existing.every((group) => this.staleGroup(group, pair, strategy, strategies))) continue;
      try {
        if (this.dismissed(strategy)) continue;
        const same = existing.find((group) => group.leftSymbol === pair.leftSymbol
          && group.rightSymbol === pair.rightSymbol
          && group.leftDirection === pair.leftDirection
          && group.rightDirection === pair.rightDirection);
        // Replace atomically: a failed insert must not leave the pair without its previous group.
        const replaced = existing.filter((group) => group !== same);
        this.database.transaction(() => {
          for (const group of replaced) this.database.prepare('DELETE FROM hedge_groups WHERE id = ?').run(group.id);
          if (same) {
            // The same pair traded again: keep the group and the user's auto-flatten choice.
            this.database.prepare('UPDATE hedge_groups SET source_strategy_id = ? WHERE id = ?').run(strategy.id, same.id);
          } else {
            this.insertStrategyGroup(strategy.id as string, strategy.config as Record<string, unknown>, pair.leftSymbol, pair.rightSymbol);
          }
        })();
        for (const group of replaced) this.removeGroup(group.id);
        if (same) this.resetGroupState(same.id);
        for (const group of existing) {
          this.audit('leg_guard_group_replaced', { groupId: group.id, strategyId: strategy.id, relinked: group === same });
        }
      } catch (error) {
        // Never let group bookkeeping break portfolio reconciliation or event ingestion.
        this.audit('leg_guard_strategy_group_failed', { strategyId: strategy.id, reason: String(error) });
      }
    }
  }

  private insertStrategyGroup(
    strategyId: string,
    config: Record<string, unknown>,
    leftSymbol: string,
    rightSymbol: string,
  ): void {
    const target = typeof config.totalAmount === 'string'
      ? decimal(config.totalAmount)
      : decimal(typeof config.perOrderQuantity === 'string' ? config.perOrderQuantity : '0');
    if (!target.gt(0)) return;
    this.database.prepare(`INSERT INTO hedge_groups
      (id, asset, left_symbol, right_symbol, left_direction, right_direction,
        left_target_quantity, right_target_quantity, created_at, source,
        source_strategy_id, status, auto_flatten_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'strategy', ?, 'normal', 0)`).run(
      `HG-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
      String(config.asset),
      leftSymbol,
      rightSymbol,
      directionForSide(String(config.leftSide)),
      directionForSide(String(config.rightSide)),
      target.toString(),
      target.toString(),
      new Date(this.now()).toISOString(),
      strategyId,
    );
  }
}

interface StrategyPair {
  leftSymbol: string;
  rightSymbol: string;
  leftDirection: HedgeGroupDirection;
  rightDirection: HedgeGroupDirection;
}

/**
 * Only plain opening pairs become hedge groups. Close plans and reduce-only runs are exits;
 * premium (ADR) hedges use venue-specific share ratios this guard does not model.
 */
function strategyPair(strategy: Record<string, unknown>): StrategyPair | null {
  const config = strategy.config as Record<string, unknown> | undefined;
  if (!config
    || config.closePlan
    || config.reduceOnly === true
    || config.kind === 'premium'
    || typeof config.leftSide !== 'string'
    || typeof config.rightSide !== 'string') return null;
  try {
    const legs = legsOf(config as unknown as CreateStrategyInput);
    return {
      leftSymbol: legs.left.symbol,
      rightSymbol: legs.right.symbol,
      leftDirection: directionForSide(config.leftSide),
      rightDirection: directionForSide(config.rightSide),
    };
  } catch {
    return null; // malformed legacy config: ignore
  }
}

/** Net quantity each leg still holds according to the strategy's own orders. */
function ledgerOf(strategy: Record<string, unknown>): { left: Decimal; right: Decimal } {
  const read = (value: unknown) => decimal(typeof value === 'string' ? value : '0');
  return { left: read(strategy.filledLeft), right: read(strategy.filledRight) };
}

function ledgerKey(strategy: Record<string, unknown>): string {
  const { left, right } = ledgerOf(strategy);
  return `${left.toString()}|${right.toString()}`;
}

export function isLegGuardAttribute(attribute: string | null | undefined): boolean {
  return attribute !== undefined
    && attribute !== null
    && SPECIAL_ATTRIBUTES.has(attribute.toUpperCase());
}
