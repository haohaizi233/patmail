-- PatMail Observability Center - Phase 10.3 Unit-Aware Business Operation Projections
-- Additive, idempotent migration compatible with SQLite and PostgreSQL 16/18.

CREATE TABLE IF NOT EXISTS business_operation_states (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    department_id TEXT,
    metric_id TEXT NOT NULL DEFAULT 'default',
    business_unit TEXT NOT NULL DEFAULT 'unknown_unit',
    measurement_version INTEGER NOT NULL DEFAULT 0,
    business_item_id TEXT,
    effective_outcome TEXT NOT NULL,
    certainty TEXT NOT NULL DEFAULT 'not_applicable',
    item_count INTEGER NOT NULL DEFAULT 1,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    failure_attempt_count INTEGER NOT NULL DEFAULT 0,
    first_occurred_at TEXT NOT NULL,
    last_occurred_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, workflow_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_biz_ops_org_unit
    ON business_operation_states (organization_id, business_unit, measurement_version);

CREATE INDEX IF NOT EXISTS idx_biz_ops_org_wf_time
    ON business_operation_states (organization_id, workflow_id, last_occurred_at);

CREATE INDEX IF NOT EXISTS idx_biz_ops_org_run
    ON business_operation_states (organization_id, installation_id, run_id);
