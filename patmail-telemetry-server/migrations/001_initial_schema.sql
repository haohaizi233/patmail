-- PatMail Observability Center - Initial Schema (PostgreSQL / SQLite compatible concepts)
-- Idempotency guarantee: UNIQUE(event_id) on telemetry_events.
-- Note: For PostgreSQL partitioning in future scale-out, partition by month with composite PK
--       and keep a dedicated dedupe ledger table keyed by event_id.

CREATE TABLE IF NOT EXISTS organizations (
    organization_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS departments (
    department_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS installations (
    installation_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    department_id TEXT,
    extension_version TEXT NOT NULL DEFAULT 'unknown',
    desktop_version TEXT,
    browser_major_version INTEGER,
    compatibility_target TEXT,
    credential_hash TEXT NOT NULL,
    credential_revoked INTEGER NOT NULL DEFAULT 0,
    last_received_at TEXT,
    last_sync_at TEXT,
    last_sync_error TEXT,
    estimated_queue_size INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_batches (
    batch_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    first_sequence INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL,
    event_count INTEGER NOT NULL,
    accepted_count INTEGER NOT NULL,
    duplicate_count INTEGER NOT NULL,
    rejected_count INTEGER NOT NULL,
    received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_events (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    department_id TEXT,
    installation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    schema_version INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    event_class TEXT,
    severity TEXT NOT NULL,
    source TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    extension_version TEXT,
    compatibility_target TEXT,
    pseudonymous_user_id TEXT,
    workflow_id TEXT,
    category_id TEXT,
    run_id TEXT,
    attempt_id TEXT,
    trace_id TEXT,
    span_id TEXT,
    parent_span_id TEXT,
    step_id TEXT,
    capability_id TEXT,
    outcome_status TEXT,
    duration_ms INTEGER,
    error_code TEXT,
    error_category TEXT,
    certainty TEXT,
    side_effect_state TEXT,
    metrics_json TEXT,
    attributes_json TEXT,
    UNIQUE (installation_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_events_org_time ON telemetry_events (organization_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_workflow_time ON telemetry_events (workflow_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON telemetry_events (run_id);
CREATE INDEX IF NOT EXISTS idx_events_trace_id ON telemetry_events (trace_id);
CREATE INDEX IF NOT EXISTS idx_events_error_code ON telemetry_events (error_code);

CREATE TABLE IF NOT EXISTS workflow_runs (
    run_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    department_id TEXT,
    installation_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    category_id TEXT,
    trace_id TEXT NOT NULL,
    extension_version TEXT,
    pseudonymous_user_id TEXT,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    duration_ms INTEGER,
    item_detected INTEGER NOT NULL DEFAULT 0,
    item_processed INTEGER NOT NULL DEFAULT 0,
    item_verified INTEGER NOT NULL DEFAULT 0,
    item_failed INTEGER NOT NULL DEFAULT 0,
    item_skipped INTEGER NOT NULL DEFAULT 0,
    item_unknown INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    has_wal_pending INTEGER NOT NULL DEFAULT 0,
    data_complete INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS error_fingerprints (
    fingerprint TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    error_category TEXT NOT NULL,
    error_code TEXT NOT NULL,
    component_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    occurrence_count INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    affected_installations_json TEXT NOT NULL DEFAULT '[]',
    primary_version TEXT,
    sample_run_id TEXT,
    severity TEXT NOT NULL DEFAULT 'error',
    recoverable INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS manual_efficiency_baselines (
    baseline_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    business_unit TEXT NOT NULL,
    baseline_seconds_per_unit REAL NOT NULL,
    hourly_cost_cny REAL,
    sample_size INTEGER NOT NULL DEFAULT 0,
    measurement_method TEXT NOT NULL DEFAULT 'manual_sampling',
    confidence_level TEXT NOT NULL DEFAULT 'medium',
    review_status TEXT NOT NULL DEFAULT 'draft',
    effective_from TEXT NOT NULL,
    effective_until TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_daily_metrics (
    metric_date TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    department_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 0,
    active_users INTEGER NOT NULL DEFAULT 0,
    verified_items INTEGER NOT NULL DEFAULT 0,
    failed_items INTEGER NOT NULL DEFAULT 0,
    unknown_items INTEGER NOT NULL DEFAULT 0,
    error_events INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (metric_date, organization_id, department_id, workflow_id)
);

CREATE TABLE IF NOT EXISTS security_audit_logs (
    audit_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action TEXT NOT NULL,
    target_resource TEXT NOT NULL,
    outcome TEXT NOT NULL,
    created_at TEXT NOT NULL
);
