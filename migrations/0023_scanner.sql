-- P3 opportunity scanner state and cache. Existing migrations are immutable.
-- @ensure-column crossex_instruments support_cross INTEGER NOT NULL DEFAULT 1

CREATE TABLE IF NOT EXISTS scanner_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  settings_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scanner_runs (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id TEXT,
  status TEXT NOT NULL,
  progress_json TEXT NOT NULL,
  results_json TEXT NOT NULL,
  last_run_at TEXT,
  next_run_at TEXT,
  oi_coverage_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scanner_input_cache (
  symbol TEXT NOT NULL,
  input_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (symbol, input_kind)
);

CREATE TABLE IF NOT EXISTS scanner_open_interest_cache (
  symbol TEXT PRIMARY KEY,
  venue TEXT NOT NULL,
  open_interest_usd REAL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'unknown')),
  reason TEXT,
  fetched_at TEXT NOT NULL
);

INSERT OR IGNORE INTO scanner_settings (singleton, settings_json, updated_at)
VALUES (1, '{}', datetime('now'));
