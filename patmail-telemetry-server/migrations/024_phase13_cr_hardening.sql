-- Phase 13 CR hardening (PostgreSQL idempotent DDL):
-- CR-06: Resumable deterministic network backfill cursor/state column.
-- CR-10: Monotonic alias observation timestamp so late older reports cannot revert a newer alias.

ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS network_indexed_v INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_backfill
    ON telemetry_events (event_type, network_indexed_v, occurred_at_us, event_id);

ALTER TABLE telemetry_accounts ADD COLUMN IF NOT EXISTS alias_observed_at TEXT;
ALTER TABLE telemetry_accounts ADD COLUMN IF NOT EXISTS alias_observed_at_us BIGINT NOT NULL DEFAULT 0;
