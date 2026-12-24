-- PatMail Observability Center - Phase 10 Policy Center, Diagnostics & Dynamic Workflow Catalog
-- Compatible with both SQLite and PostgreSQL 16 (additive, non-destructive).

CREATE TABLE IF NOT EXISTS telemetry_policies (
    organization_id TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    scope_type TEXT NOT NULL DEFAULT 'organization',
    scope_target TEXT NOT NULL DEFAULT '*',
    active_revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, policy_id)
);

CREATE TABLE IF NOT EXISTS telemetry_policy_versions (
    organization_id TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    etag TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    published_at TEXT,
    notes TEXT,
    PRIMARY KEY (organization_id, policy_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_policy_versions_org_status
    ON telemetry_policy_versions (organization_id, status, revision);

CREATE TABLE IF NOT EXISTS installation_policy_states (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    applied_revision INTEGER NOT NULL DEFAULT 0,
    target_revision INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending',
    last_checked_at TEXT,
    last_applied_at TEXT,
    last_error TEXT,
    PRIMARY KEY (organization_id, installation_id)
);

CREATE TABLE IF NOT EXISTS diagnostic_sessions (
    session_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    started_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    revoked_by TEXT,
    revoked_at TEXT,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diag_org_inst_exp
    ON diagnostic_sessions (organization_id, installation_id, expires_at);

CREATE TABLE IF NOT EXISTS workflow_catalog_versions (
    organization_id TEXT NOT NULL,
    catalog_revision TEXT NOT NULL,
    extension_version TEXT NOT NULL,
    reported_by_installation_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, catalog_revision)
);

CREATE TABLE IF NOT EXISTS workflow_catalog_entries (
    organization_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    measurement_version INTEGER NOT NULL DEFAULT 1,
    display_name TEXT NOT NULL,
    category_id TEXT NOT NULL,
    measurement_profile TEXT NOT NULL DEFAULT 'generic',
    business_unit TEXT NOT NULL DEFAULT 'workflow_item',
    business_unit_label TEXT NOT NULL DEFAULT '已处理业务单元',
    operation_type TEXT NOT NULL DEFAULT 'unknown',
    source TEXT NOT NULL DEFAULT 'system',
    status TEXT NOT NULL DEFAULT 'active',
    catalog_revision TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, workflow_id, measurement_version)
);

CREATE INDEX IF NOT EXISTS idx_catalog_entries_org_wf
    ON workflow_catalog_entries (organization_id, workflow_id);

CREATE TABLE IF NOT EXISTS policy_audit_logs (
    audit_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT NOT NULL,
    from_revision INTEGER,
    to_revision INTEGER,
    detail_json TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_policy_audit_org_created
    ON policy_audit_logs (organization_id, created_at);

CREATE TABLE IF NOT EXISTS business_item_facts (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    business_item_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    measurement_version INTEGER NOT NULL DEFAULT 1,
    business_unit TEXT NOT NULL,
    outcome TEXT NOT NULL,
    certainty TEXT NOT NULL DEFAULT 'not_applicable',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, run_id, business_item_id)
);
