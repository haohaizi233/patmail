CREATE TABLE IF NOT EXISTS measurement_catalog_state (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  active_digest TEXT NOT NULL,
  previous_digest TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS measurement_catalog_history (
  revision INTEGER PRIMARY KEY,
  action TEXT NOT NULL,
  from_digest TEXT,
  to_digest TEXT NOT NULL,
  catalog_version TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  reason TEXT,
  idempotency_key TEXT,
  request_digest TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_measurement_catalog_history_idem
  ON measurement_catalog_history (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
