CREATE TABLE IF NOT EXISTS historical_resolution_batches (
  resolution_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  status TEXT NOT NULL,
  source_state TEXT NOT NULL,
  workflow_id TEXT,
  historical_catalog_digest TEXT NOT NULL,
  historical_catalog_version TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  candidate_event_ids_json TEXT NOT NULL,
  matched_events INTEGER NOT NULL,
  eligible_events INTEGER NOT NULL,
  skipped_events INTEGER NOT NULL,
  estimated_delta_json TEXT NOT NULL,
  catalog_revision INTEGER NOT NULL,
  idempotency_key TEXT,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  applied_by TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hist_res_org_idem
  ON historical_resolution_batches (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
