-- PatMail Observability Center - Phase 8 Security, Tenant Isolation & Event Projection Migration
-- Non-destructive migration designed for both fresh databases and existing v1 schemas.

CREATE TABLE IF NOT EXISTS enrollment_tokens (
    token_hash TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    authorized_department_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'terminal_enroll',
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    consumed_by_installation_id TEXT,
    revoked INTEGER NOT NULL DEFAULT 0,
    issued_by TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_users (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    department_ids_json TEXT NOT NULL DEFAULT '[]',
    roles_json TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
    session_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    organization_id TEXT NOT NULL,
    department_ids_json TEXT NOT NULL DEFAULT '[]',
    roles_json TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- Tenant-scoped workflow runs (v2 table with composite PK preventing cross-tenant collisions)
CREATE TABLE IF NOT EXISTS workflow_runs_v2 (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    department_id TEXT,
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
    completeness_status TEXT NOT NULL DEFAULT 'partial',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_runs_v2_org_started ON workflow_runs_v2 (organization_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_v2_org_wf ON workflow_runs_v2 (organization_id, workflow_id);
CREATE INDEX IF NOT EXISTS idx_runs_v2_org_dept ON workflow_runs_v2 (organization_id, department_id);

-- Tenant-scoped error fingerprints (independent lifecycle per organization)
CREATE TABLE IF NOT EXISTS error_fingerprints_v2 (
    organization_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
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
    recoverable INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (organization_id, fingerprint)
);

-- Event payload digest table for conflict detection (same event_id with different payload)
CREATE TABLE IF NOT EXISTS telemetry_event_digests (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    payload_sha256 TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);
