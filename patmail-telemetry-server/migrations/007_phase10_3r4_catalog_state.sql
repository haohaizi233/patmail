-- Phase 10.3-R4 (R806.6 / AC827): Persistent active trusted measurement catalog across server restarts.
CREATE TABLE IF NOT EXISTS measurement_catalog_versions (
  content_digest TEXT PRIMARY KEY,
  catalog_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  catalog_json TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  activated_by TEXT NOT NULL,
  activated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_measurement_catalog_active
  ON measurement_catalog_versions (is_active, activated_at);
