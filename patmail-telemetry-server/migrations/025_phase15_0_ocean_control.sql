-- Phase 15.0: Enterprise Workflow Release Approval & Synthetic Authorization Control Plane
-- Portable DDL compatible with both SQLite and PostgreSQL.
-- Strictly separated from telemetry ingestion and business workflow execution.

CREATE TABLE IF NOT EXISTS ocean_control_org_state (
    organization_id TEXT PRIMARY KEY,
    control_enabled INTEGER NOT NULL DEFAULT 0,
    submission_enabled INTEGER NOT NULL DEFAULT 0,
    synthetic_auth_enabled INTEGER NOT NULL DEFAULT 0,
    gate_epoch INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocean_control_memberships (
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    roles_json TEXT NOT NULL DEFAULT '[]',
    department_ids_json TEXT NOT NULL DEFAULT '[]',
    is_org_wide INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    revision INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT,
    granted_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, actor_id)
);

CREATE TABLE IF NOT EXISTS ocean_device_actor_bindings (
    organization_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    revision INTEGER NOT NULL DEFAULT 1,
    approved_by TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, binding_id)
);

CREATE INDEX IF NOT EXISTS idx_ocean_bindings_org_actor_inst
    ON ocean_device_actor_bindings (organization_id, actor_id, installation_id, status);

CREATE TABLE IF NOT EXISTS ocean_control_client_sessions (
    session_hash TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    binding_revision INTEGER NOT NULL,
    audience TEXT NOT NULL,
    purpose TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocean_artifact_registry (
    organization_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    artifact_revision INTEGER NOT NULL,
    schema_version INTEGER NOT NULL,
    artifact_digest TEXT NOT NULL,
    canonical_json TEXT NOT NULL,
    capability_matrix_json TEXT NOT NULL,
    graph_content_id TEXT NOT NULL,
    catalog_signature TEXT NOT NULL,
    rules_version TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    registered_by TEXT NOT NULL,
    verified_by TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    PRIMARY KEY (organization_id, artifact_id, artifact_revision)
);

CREATE INDEX IF NOT EXISTS idx_ocean_artifacts_org_digest
    ON ocean_artifact_registry (organization_id, artifact_digest);

CREATE TABLE IF NOT EXISTS ocean_policy_revisions (
    organization_id TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL,
    allowed_capabilities_json TEXT NOT NULL,
    required_approvals INTEGER NOT NULL,
    auth_ttl_seconds INTEGER NOT NULL,
    max_submissions_per_artifact INTEGER NOT NULL,
    max_commands_per_minute INTEGER NOT NULL,
    max_unredeemed_per_actor INTEGER NOT NULL,
    max_unredeemed_per_org INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    published_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, policy_revision)
);

CREATE TABLE IF NOT EXISTS ocean_submissions (
    organization_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    department_id TEXT NOT NULL,
    submitter_actor_id TEXT NOT NULL,
    source_release_id TEXT NOT NULL,
    source_candidate_version INTEGER NOT NULL,
    source_candidate_revision INTEGER NOT NULL,
    source_design_id TEXT NOT NULL,
    source_design_version INTEGER NOT NULL,
    source_design_revision INTEGER NOT NULL,
    source_design_content_digest TEXT NOT NULL,
    frozen_plan_digest TEXT NOT NULL,
    evidence_digest TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    artifact_revision INTEGER,
    artifact_digest TEXT NOT NULL,
    evidence_tier TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    required_approvals INTEGER NOT NULL,
    blocking_codes_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    validity_status TEXT NOT NULL,
    current_revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, submission_id)
);

CREATE INDEX IF NOT EXISTS idx_ocean_submissions_org_status_time
    ON ocean_submissions (organization_id, status, updated_at, submission_id);

CREATE INDEX IF NOT EXISTS idx_ocean_submissions_org_dept_time
    ON ocean_submissions (organization_id, department_id, updated_at);

CREATE INDEX IF NOT EXISTS idx_ocean_submissions_org_artifact
    ON ocean_submissions (organization_id, artifact_id);

CREATE TABLE IF NOT EXISTS ocean_submission_versions (
    organization_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    submission_digest TEXT NOT NULL,
    artifact_digest TEXT NOT NULL,
    evidence_digest TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, submission_id, revision)
);

CREATE TABLE IF NOT EXISTS ocean_approval_decisions (
    organization_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    submission_revision INTEGER NOT NULL,
    artifact_digest TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    reviewer_actor_id TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    decision_digest TEXT NOT NULL,
    decided_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, approval_id),
    UNIQUE (organization_id, submission_id, submission_revision, reviewer_actor_id)
);

CREATE INDEX IF NOT EXISTS idx_ocean_decisions_org_sub_rev
    ON ocean_approval_decisions (organization_id, submission_id, submission_revision);

CREATE TABLE IF NOT EXISTS ocean_signing_keys (
    organization_id TEXT NOT NULL,
    kid TEXT NOT NULL,
    algorithm TEXT NOT NULL,
    public_key_pem TEXT NOT NULL,
    status TEXT NOT NULL,
    key_revision INTEGER NOT NULL,
    is_test_key INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    PRIMARY KEY (organization_id, kid)
);

CREATE TABLE IF NOT EXISTS ocean_authorizations (
    organization_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    submission_revision INTEGER NOT NULL,
    approval_set_digest TEXT NOT NULL,
    subject_actor_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    verified_binding_id TEXT NOT NULL,
    verified_binding_revision INTEGER NOT NULL,
    session_binding_hash TEXT NOT NULL,
    source_release_id TEXT NOT NULL,
    source_candidate_version INTEGER NOT NULL,
    source_candidate_revision INTEGER NOT NULL,
    artifact_digest TEXT NOT NULL,
    plan_digest TEXT NOT NULL,
    evidence_digest TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL,
    gate_epoch INTEGER NOT NULL,
    kid TEXT NOT NULL,
    key_revision INTEGER NOT NULL,
    purpose TEXT NOT NULL,
    allowed_capabilities_json TEXT NOT NULL,
    max_redemptions INTEGER NOT NULL DEFAULT 1,
    risk_level TEXT NOT NULL,
    nonce TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    jws_sha256 TEXT NOT NULL,
    state TEXT NOT NULL,
    issued_by TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    issued_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at TEXT,
    revoked_by TEXT,
    PRIMARY KEY (organization_id, grant_id)
);

CREATE INDEX IF NOT EXISTS idx_ocean_auth_org_state_exp
    ON ocean_authorizations (organization_id, state, expires_at_ms);

CREATE INDEX IF NOT EXISTS idx_ocean_auth_org_subj_state
    ON ocean_authorizations (organization_id, subject_actor_id, state);

CREATE INDEX IF NOT EXISTS idx_ocean_auth_org_sub_rev
    ON ocean_authorizations (organization_id, submission_id, submission_revision);

CREATE TABLE IF NOT EXISTS ocean_authorization_receipts (
    organization_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    subject_actor_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    submission_revision INTEGER NOT NULL,
    artifact_digest TEXT NOT NULL,
    purpose TEXT NOT NULL,
    receipt_kind TEXT NOT NULL,
    execution_occurred INTEGER NOT NULL DEFAULT 0,
    executor_invocations INTEGER NOT NULL DEFAULT 0,
    receipt_digest TEXT NOT NULL,
    redeemed_at TEXT NOT NULL,
    redeemed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (organization_id, receipt_id),
    UNIQUE (organization_id, grant_id)
);

CREATE TABLE IF NOT EXISTS ocean_control_operations (
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    operation_kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    result_ref_id TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, actor_id, operation_kind, idempotency_key)
);

CREATE TABLE IF NOT EXISTS ocean_control_audit (
    organization_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    role TEXT NOT NULL,
    department_id TEXT,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    reason_code TEXT NOT NULL,
    status TEXT NOT NULL,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_ocean_audit_org_time
    ON ocean_control_audit (organization_id, created_at, event_id);

CREATE INDEX IF NOT EXISTS idx_ocean_audit_org_target
    ON ocean_control_audit (organization_id, target_id);
