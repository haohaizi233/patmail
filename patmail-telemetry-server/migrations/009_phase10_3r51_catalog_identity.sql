CREATE TABLE IF NOT EXISTS telemetry_catalog_identity_audit (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  previous_state TEXT,
  new_state TEXT NOT NULL,
  resolved_catalog_version TEXT,
  resolved_catalog_digest TEXT,
  resolution_source TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
