-- PatMail Phase 12.5: Account Identity, Department History, Event Attribution, and Business Outcome Facts
-- Dual-backend compatible (PostgreSQL 16 + SQLite). Additive & idempotent.
-- Avoid semicolons inside SQL comments for compatibility with naive SQL splitters.

CREATE TABLE IF NOT EXISTS identity_sources (
    organization_id TEXT NOT NULL,
    source_system_id TEXT NOT NULL,
    allowed_aliases_json TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, source_system_id)
);

CREATE TABLE IF NOT EXISTS telemetry_accounts (
    account_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    source_system_id TEXT NOT NULL,
    source_subject_key TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    display_alias TEXT NOT NULL,
    current_business_department_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    first_observed_at TEXT NOT NULL,
    first_observed_at_us BIGINT NOT NULL,
    last_observed_at TEXT NOT NULL,
    last_observed_at_us BIGINT NOT NULL,
    last_business_at TEXT,
    last_business_at_us BIGINT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (organization_id, source_system_id, source_subject_key, key_version)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_accounts_org_dept
    ON telemetry_accounts (organization_id, current_business_department_id);

CREATE TABLE IF NOT EXISTS account_subject_bindings (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    source_system_id TEXT NOT NULL,
    subject_ref TEXT NOT NULL,
    binding_version INTEGER NOT NULL DEFAULT 1,
    account_id TEXT NOT NULL,
    verification_source TEXT NOT NULL DEFAULT 'easy_session',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, source_system_id, subject_ref, binding_version)
);

CREATE INDEX IF NOT EXISTS idx_account_subject_bindings_account
    ON account_subject_bindings (organization_id, account_id);

CREATE TABLE IF NOT EXISTS account_installations (
    organization_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    first_observed_at TEXT NOT NULL,
    last_observed_at TEXT NOT NULL,
    last_business_at TEXT,
    protocol_capabilities_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (organization_id, account_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_account_installations_inst
    ON account_installations (organization_id, installation_id);

CREATE TABLE IF NOT EXISTS external_department_mappings (
    organization_id TEXT NOT NULL,
    source_system_id TEXT NOT NULL,
    external_dept_key TEXT NOT NULL,
    department_id TEXT NOT NULL,
    parent_department_id TEXT,
    dept_name TEXT NOT NULL,
    dept_full_name TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    valid_from TEXT,
    valid_to TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, source_system_id, external_dept_key)
);

CREATE INDEX IF NOT EXISTS idx_ext_dept_map_dept
    ON external_department_mappings (organization_id, department_id);

CREATE TABLE IF NOT EXISTS department_observations (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    observation_ref TEXT NOT NULL,
    source_system_id TEXT NOT NULL,
    subject_ref TEXT NOT NULL,
    external_dept_key TEXT,
    resolved_department_id TEXT,
    method TEXT NOT NULL DEFAULT 'unknown',
    resolution_state TEXT NOT NULL DEFAULT 'unassigned',
    observed_at TEXT NOT NULL,
    observed_at_us BIGINT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, observation_ref)
);

CREATE TABLE IF NOT EXISTS account_department_history (
    history_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    department_id TEXT,
    valid_from TEXT NOT NULL,
    valid_from_us BIGINT NOT NULL,
    valid_to TEXT,
    valid_to_us BIGINT,
    observed_at TEXT NOT NULL,
    observed_at_us BIGINT NOT NULL,
    received_at TEXT NOT NULL,
    received_at_us BIGINT NOT NULL,
    source TEXT NOT NULL DEFAULT 'easy_session',
    confidence TEXT NOT NULL DEFAULT 'observed',
    evidence_version INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    reason_code TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_acct_dept_hist_lookup
    ON account_department_history (organization_id, account_id, valid_from_us, valid_to_us);

CREATE TABLE IF NOT EXISTS identity_observation_receipts (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    observation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, observation_id)
);

CREATE TABLE IF NOT EXISTS event_attributions (
    organization_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    source_system_id TEXT,
    subject_ref TEXT,
    binding_version INTEGER,
    department_observation_ref TEXT,
    account_id TEXT,
    business_department_id TEXT,
    account_state TEXT NOT NULL DEFAULT 'unknown',
    department_state TEXT NOT NULL DEFAULT 'unassigned',
    evidence_version INTEGER NOT NULL DEFAULT 1,
    revision_source TEXT NOT NULL DEFAULT 'ingest',
    occurred_at_us BIGINT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (organization_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_attr_org_acct_time
    ON event_attributions (organization_id, account_id, occurred_at_us);
CREATE INDEX IF NOT EXISTS idx_event_attr_org_dept_time
    ON event_attributions (organization_id, business_department_id, occurred_at_us);
CREATE INDEX IF NOT EXISTS idx_event_attr_pending
    ON event_attributions (organization_id, installation_id, subject_ref, account_state);

CREATE TABLE IF NOT EXISTS business_outcome_facts (
    outcome_fact_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    source_system_id TEXT,
    outcome_key TEXT,
    workflow_id TEXT NOT NULL,
    metric_id TEXT NOT NULL,
    business_unit TEXT NOT NULL,
    measurement_version TEXT NOT NULL,
    operation_semantic TEXT NOT NULL,
    business_period TEXT NOT NULL,
    account_id TEXT,
    business_department_id TEXT,
    installation_id TEXT NOT NULL,
    run_id TEXT,
    event_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    occurred_at_us BIGINT NOT NULL,
    has_stable_key INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_key
    ON business_outcome_facts (organization_id, outcome_key);
CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_time
    ON business_outcome_facts (organization_id, occurred_at_us);
CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_acct
    ON business_outcome_facts (organization_id, account_id, occurred_at_us);
CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_dept
    ON business_outcome_facts (organization_id, business_department_id, occurred_at_us);
CREATE UNIQUE INDEX IF NOT EXISTS uq_outcome_facts_org_event
    ON business_outcome_facts (organization_id, event_id);

CREATE TABLE IF NOT EXISTS identity_revisions (
    revision_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    affected_rows INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT,
    reverted_by_revision_id TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identity_revisions_org_time
    ON identity_revisions (organization_id, created_at);
