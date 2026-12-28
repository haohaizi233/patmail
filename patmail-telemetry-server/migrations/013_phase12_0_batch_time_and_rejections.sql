ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS received_at_us BIGINT;

CREATE INDEX IF NOT EXISTS idx_batches_org_received_us
  ON telemetry_batches (organization_id, received_at_us);

CREATE TABLE IF NOT EXISTS telemetry_rejected_events (
  id SERIAL PRIMARY KEY,
  organization_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  received_at_us BIGINT,
  reason_code TEXT NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 1,
  event_type TEXT,
  extension_version TEXT,
  workflow_id TEXT,
  rejected_count INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_rejected_events_org_received_us
  ON telemetry_rejected_events (organization_id, received_at_us);

CREATE INDEX IF NOT EXISTS idx_rejected_events_org_inst_received_us
  ON telemetry_rejected_events (organization_id, installation_id, received_at_us);
