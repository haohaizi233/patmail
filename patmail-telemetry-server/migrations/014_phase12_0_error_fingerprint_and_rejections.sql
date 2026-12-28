-- Phase 12.0 R2: Exact error fingerprint attribution & event-level receive timestamp
-- Idempotent forward-only migration for PostgreSQL 16 (mirrored in Database.ensure_phase12_0_schema for SQLite).

ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS error_fingerprint TEXT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS occurred_at_us BIGINT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS received_at_us BIGINT;

CREATE INDEX IF NOT EXISTS idx_telemetry_events_org_err_fp
  ON telemetry_events (organization_id, error_fingerprint, occurred_at_us DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_org_received_us
  ON telemetry_events (organization_id, received_at_us);
