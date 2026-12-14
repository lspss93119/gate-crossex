CREATE TABLE IF NOT EXISTS notification_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  chat_id TEXT,
  leg_guard INTEGER NOT NULL DEFAULT 1 CHECK (leg_guard IN (0, 1)),
  fills_strategy INTEGER NOT NULL DEFAULT 1 CHECK (fills_strategy IN (0, 1)),
  funding_flip INTEGER NOT NULL DEFAULT 1 CHECK (funding_flip IN (0, 1)),
  scanner_hit INTEGER NOT NULL DEFAULT 1 CHECK (scanner_hit IN (0, 1)),
  exit_rule INTEGER NOT NULL DEFAULT 1 CHECK (exit_rule IN (0, 1)),
  dedupe_minutes INTEGER NOT NULL DEFAULT 30 CHECK (dedupe_minutes >= 0),
  funding_flip_count INTEGER NOT NULL DEFAULT 3 CHECK (funding_flip_count >= 1),
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO notification_settings (singleton, updated_at)
VALUES (1, datetime('now'));
