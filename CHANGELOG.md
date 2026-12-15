# Changelog

All notable changes to Gate CrossEx are documented in this file.

## [0.2.5-custom.1] - Unreleased (personal fork)

### Added

- Leg guard (fixes upstream issue #5): hedge groups keep the two legs of a pair linked after the strategy ends (created automatically from opening pair strategies, or bound manually on the portfolio page). The guard watches private-stream and REST positions and flags `warning` / `single_leg` when a leg is liquidated (`LIQ` / `REDUCE` / `ADL` order attributes), reduced by an order this terminal did not place, or left imbalanced beyond a threshold (default 5 %) for longer than a grace period (default 30 s). Every alert is audited, pauses the strategy that opened the group, and is pushed to the UI. Optional per-group auto-flatten (off by default, live mode only) reduces the remaining leg with reduce-only orders: maker first, then taker, re-reading positions before every attempt, waiting for each order to settle, refusing to stack on any open order for the symbol, and giving up after the configured attempts until reset by the user. Intentional terminal closes only raise a warning.

- Opportunity scanner page (read-only, never places orders): pairs every CrossEx perpetual that supports cross margin across Gate, Binance, OKX, Bybit, Kraken, Deribit, Hyperliquid and Lighter (both directions, open interest ≥ $1M per leg) and scores the user's five checks on settled funding in 4h buckets and 4h prices, with the 24h entry gate, 30-day-listing and 7-day price-range exclusions, cooling, estimated 7-day net and a verdict (可开 / 等价差 / 观察). Scans every 4 hours (first one shortly after start), shows per-venue open-interest coverage and exclusion statistics, prefills the Strategy page from a row, and sends a Telegram message for new 可开 hits. All thresholds are configurable. Includes an offline backtest (`scripts/scanner-backtest-fetch.mjs` into a separate SQLite file, then `scripts/scanner-backtest.mjs`) that replays the same metric code without look-ahead.
- Scanner speed: a scan is computed from the local cache in about 1–2 s (was ~7 min). A background refresher keeps funding, 4h prices and open interest fresh incrementally (new settlements and closed candles only), with per-venue lanes under documented public limits, a cool-down on HTTP 403/418/429, per-symbol failure backoff, and history fetched only for symbols above the open-interest threshold. The page shows data freshness, paused venues and a pair funnel whose counts add up.

- Telegram notifications (off by default, configured in Settings): bot token stored only in the OS keychain under its own profile (never SQLite, logs, audit or API responses; refused when the vault is not the keychain), chat ID, per-type switches, test message. Messages in Traditional Chinese for single-leg alerts, auto-flatten failure/give-up and recovery, ADL rank increases, strategy completed/failed/paused, manual fills, and net funding turning to paying for N consecutive settlements. Dedupe window, 1 msg/s and 20/min rate limit, retries for transient Telegram errors, and dedupe only after delivery. Sending never blocks or throws into trading code. `https://api.telegram.org` added to the outbound allowlist.

- Single-leg protection has its own portfolio tab with an alert dot, an alert banner on the positions tab, in-app confirmations that explain auto-flatten, per-setting help, and full Chinese text.

### Fixed

- The funding history page was empty for assets listed on all eight venues (such as BTC) because the request was limited to seven contracts.
- Leg guard now also covers an opening where only the first leg filled, including one that was paused or stopped (for example after three failed hedge attempts) before both legs were ever seen. It warns while the strategy is filling, and treats the exposure as single-leg when the strategy has ended or five minutes pass without a hedge. An unbound group stays unbound until its strategy fills again, and the leftover group of an older, closed trade no longer blocks a new one on the same contract.
- The portfolio store no longer drops open positions when Gate's private push reports `position_side: NONE` (seen around hourly funding settlement); only an explicit zero quantity closes a position, and sideless pushes trigger a REST check.
- A leg missing, imbalanced or in the wrong direction only on the private push now waits for a REST snapshot before it counts as single-leg (LIQ/ADL events still escalate at once; after 2 minutes without REST it escalates anyway). Grace ends are re-checked on a timer, confirmed single legs are latched until REST shows balanced legs, and unbound groups are removed from open pages.

### Changed

- Forked from upstream v0.2.5 for personal use. Versioning continues as `0.2.5-custom.N`; the README explains why `./run update` must not be used on a fork install and how to update with git instead.

## [0.2.5] - 2026-09-16

### Added

- Added Lighter as a CrossEx venue: `LIGHTER_FUTURE_{asset}_USDC` perpetuals now appear in the market catalog, execution-venue menu, strategy legs, favorites, funding overview, and funding history. Chart backfill and realized funding come from Lighter's public REST API (hourly settlements, signed by paying side), and the `CROSSEX_LIGHTER` transfer account is offered for USDC moves to and from Gate Spot, matching Gate's documented restriction.
- Boros strategies with a Lighter leg are now executable on CrossEx instead of being marked manual-only.

## [0.2.4] - 2026-09-05

### Fixed

- Reconciliation now gets stuck orders cancelled by itself when Gate will not act on the id the terminal holds: it adopts the id Gate lists for the order and cancels by that id, treats Gate's `TRADE_ORDER_NOT_FOUND_ERROR` like a 404, and closes a local row only after Gate's open-order list confirms the order is gone.
- The blocked-activation panel no longer asks users to cancel orders on a Gate website, which CrossEx does not have; Retry re-sends the cancellations from the terminal and Gate's not-found responses are explained in plain language.

## [0.2.3] - 2026-09-05

### Fixed

- Live-mode activation and credential changes no longer stay blocked by stale local orders: order reconciliation now cross-checks Gate's open-order list when the order endpoint refuses an id, closes rows Gate no longer lists, and tolerates sparse order payloads.
- Blocked activations now report each unconfirmed order with its symbol, side, state, and reason in the trading-mode dialog, the backend log, and the audit trail, with a retry action instead of a bare list of ids.

### Changed

- Refreshed the transitive `browserslist` and `fast-uri` dependencies to clear the high-severity advisories that gate releases.

## [0.2.2] - 2026-08-14

### Added

- Added secure multi-account credential profiles with switching, renaming, deletion, and account-aware strategy ownership.
- Added a shared grouped-position view across Trade, Strategies, and Portfolio, including live ADL risk indicators and position-closing controls.
- Added direction-aware realized funding analytics and streamed premium-history data for paired strategies.

### Changed

- Strengthened strategy launch, execution, recovery, and ticker-delivery checks while reducing redundant authenticated and market-data work.
- Improved venue selectors, responsive layouts, light-theme coverage, typography, translations, and accessibility checks.

### Fixed

- Serialized credential mutations against live orders, leverage changes, strategy operations, and transfers.
- Prevented stale positions, fee schedules, portfolio activity, and transfer state from leaking across account switches.
- Bounded supplemental ADL enrichment so unavailable or rate-limited rank data cannot stall portfolio refreshes.

## [0.2.1] - 2026-08-10

### Added

- Added a bilingual interactive CLI update check that detects newer published GitHub releases and offers to run the existing update workflow before startup.

### Changed

- Update checks now skip non-interactive launches, development branches, pinned source refs, offline failures, and sessions with `GCT_SKIP_UPDATE_CHECK=1`.
- Source bootstraps now validate that the update-check helper is present before activating a downloaded source tree.

## [0.2.0] - 2026-08-10

### Added

- Added a Boros by Pendle fixed-rate workflow for comparing and executing fixed funding-rate opportunities.
- Added asset-grouped positions with immediate or scheduled, batched reduce-only closing.
- Added account trading-fee comparison by market.

### Changed

- Funding rates now use each venue's native settlement interval, with normalized comparisons, more efficient refreshes, and last-known-good data retention.
- Strategy launches and direct orders now validate margin requirements and leverage-tier position limits before execution.
- Strategy reconciliation and recovery now handle maker/taker execution and residual hedge repair more robustly.

### Fixed

- Added stop and log support for close-position strategies.
- Kept funding data available when optional Gate or Binance market metadata cannot be loaded.
- Updated the transitive `nanoid` dependency to a release without high-severity audit findings.
