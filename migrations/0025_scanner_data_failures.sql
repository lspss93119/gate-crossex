-- Persistent per-symbol scanner refresh failures. This is operational state, not market data.
CREATE TABLE IF NOT EXISTS scanner_data_failures (
  symbol TEXT NOT NULL,
  data_kind TEXT NOT NULL CHECK (data_kind IN ('funding', 'candles', 'open_interest')),
  venue TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  failed_at TEXT NOT NULL,
  next_retry_at TEXT NOT NULL,
  PRIMARY KEY (symbol, data_kind)
);

CREATE INDEX IF NOT EXISTS scanner_data_failures_retry_idx
  ON scanner_data_failures(next_retry_at);
