-- Phase 13: Self-adaptive Network API Observability columns & indexes on telemetry_events.
-- PostgreSQL idempotent DDL; SQLite equivalent is applied in Database.ensure_phase13_network_schema().

ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS api_host TEXT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS api_path TEXT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS api_action TEXT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS http_method TEXT;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS http_status INTEGER;
ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS transport TEXT;

CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_org_type_time
    ON telemetry_events (organization_id, event_type, occurred_at_us);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_host_path
    ON telemetry_events (organization_id, api_host, api_path, occurred_at_us);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_wf
    ON telemetry_events (organization_id, workflow_id, api_host, occurred_at_us);
