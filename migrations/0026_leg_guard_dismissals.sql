-- A strategy whose hedge group the user unbound. The group is not recreated while the strategy's
-- executed quantities (ledger) are unchanged; a new fill makes it eligible for protection again.
CREATE TABLE IF NOT EXISTS leg_guard_dismissals (
  strategy_id TEXT PRIMARY KEY REFERENCES execution_strategies(id) ON DELETE CASCADE,
  ledger TEXT NOT NULL,
  dismissed_at TEXT NOT NULL
);
