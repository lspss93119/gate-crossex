CREATE TABLE IF NOT EXISTS hedge_groups (
  id TEXT PRIMARY KEY,
  asset TEXT NOT NULL,
  left_symbol TEXT NOT NULL,
  right_symbol TEXT NOT NULL,
  left_direction TEXT NOT NULL CHECK (left_direction IN ('LONG', 'SHORT')),
  right_direction TEXT NOT NULL CHECK (right_direction IN ('LONG', 'SHORT')),
  left_target_quantity TEXT NOT NULL,
  right_target_quantity TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('strategy', 'manual')),
  source_strategy_id TEXT REFERENCES execution_strategies(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'normal' CHECK (status IN ('normal', 'warning', 'single_leg')),
  auto_flatten_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_flatten_enabled IN (0, 1))
);

CREATE INDEX IF NOT EXISTS hedge_groups_asset_idx ON hedge_groups(asset, status);
CREATE INDEX IF NOT EXISTS hedge_groups_strategy_idx ON hedge_groups(source_strategy_id);

CREATE TABLE IF NOT EXISTS leg_guard_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  imbalance_pct TEXT NOT NULL DEFAULT '5',
  grace_seconds INTEGER NOT NULL DEFAULT 30,
  adl_warn_rank INTEGER NOT NULL DEFAULT 4,
  maker_wait_seconds INTEGER NOT NULL DEFAULT 10,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO leg_guard_settings
  (singleton, imbalance_pct, grace_seconds, adl_warn_rank, maker_wait_seconds, max_attempts, updated_at)
VALUES (1, '5', 30, 4, 10, 3, datetime('now'));
