-- Scanner notification preferences and persisted per-alert delivery state.
-- @ensure-column notification_settings scanner_target INTEGER NOT NULL DEFAULT 0

CREATE TABLE IF NOT EXISTS scanner_alerts (
  kind TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (kind, alert_key)
);

UPDATE notification_settings SET scanner_hit = 0 WHERE enabled = 0;
