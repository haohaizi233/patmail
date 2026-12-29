-- Phase 12.4-R: Remote Sync Command Hardening
-- Adds immutable replay snapshot columns on telemetry_batches and server-side event proof ledger.
-- Idempotent PostgreSQL DDL. SQLite equivalent is applied by Database.ensure_phase12_4_schema().

ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS request_digest TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS response_snapshot_json TEXT;

CREATE TABLE IF NOT EXISTS sync_command_target_events (
    organization_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    lease_generation INTEGER NOT NULL,
    recorded_at_us BIGINT NOT NULL,
    PRIMARY KEY (organization_id, command_id, installation_id, event_id, source_kind)
);

CREATE INDEX IF NOT EXISTS idx_sync_cmd_target_events_lookup
    ON sync_command_target_events (organization_id, command_id, installation_id, source_kind);
