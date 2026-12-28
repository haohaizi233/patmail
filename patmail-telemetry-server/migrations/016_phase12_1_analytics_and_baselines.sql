-- PatMail Observability Center - Phase 12.1 Analytics & Baseline Metadata
-- Additive, idempotent migration preserving all historical rows.
-- NOTE: idx_runs_org_started_us on workflow_runs_v2(organization_id, started_at_us)
-- is created in Database.ensure_phase12_1_schema() after ensure_phase10_3r52f_schema()
-- guarantees the started_at_us column exists on fresh PostgreSQL 16 databases.

ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS source_description TEXT;
ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS scope_type TEXT DEFAULT 'organization';
ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS previous_baseline_id TEXT;
ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS updated_by TEXT;

CREATE INDEX IF NOT EXISTS idx_batches_org_received_at
    ON telemetry_batches (organization_id, received_at);
