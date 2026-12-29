-- Phase 12.4: Remote Sync Command Center, Leasing, Previews, Audits & Multi-Process Concurrency Slots
-- Idempotent PostgreSQL DDL; SQLite equivalent is applied by Database.ensure_phase12_4_schema().

ALTER TABLE installations ADD COLUMN IF NOT EXISTS device_alias TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS remote_sync_protocol_version INTEGER;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_activity_state TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_activity_reported_at TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_activity_reported_at_us BIGINT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_sync_state TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_poll_at TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_poll_at_us BIGINT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_pending_count INTEGER;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_pending_sampled_at TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS ack_retention_ms BIGINT;

ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS command_id TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS lease_generation INTEGER;

ALTER TABLE telemetry_sync_sessions ADD COLUMN IF NOT EXISTS command_id TEXT;
ALTER TABLE telemetry_sync_sessions ADD COLUMN IF NOT EXISTS lease_generation INTEGER;

CREATE TABLE IF NOT EXISTS sync_command_previews (
    preview_version TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    command_type TEXT NOT NULL,
    target_json TEXT NOT NULL,
    filter_json TEXT NOT NULL,
    target_ids_json TEXT NOT NULL,
    excluded_json TEXT NOT NULL,
    target_count INTEGER NOT NULL,
    unknown_capability_count INTEGER NOT NULL DEFAULT 0,
    estimated_pending_events INTEGER,
    request_digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    expires_at_us BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_commands (
    command_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    parent_command_id TEXT,
    command_type TEXT NOT NULL,
    protocol_version INTEGER NOT NULL DEFAULT 1,
    target_snapshot_json TEXT NOT NULL,
    filter_snapshot_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_by_role TEXT NOT NULL,
    reason TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    ttl_minutes INTEGER NOT NULL DEFAULT 240,
    issued_at TEXT NOT NULL,
    issued_at_us BIGINT NOT NULL,
    expires_at TEXT NOT NULL,
    expires_at_us BIGINT NOT NULL,
    cancelled_at TEXT,
    cancelled_by TEXT,
    cancel_reason TEXT,
    idempotency_key TEXT,
    request_digest TEXT NOT NULL,
    policy_revision INTEGER NOT NULL DEFAULT 0,
    frozen_target_count INTEGER NOT NULL DEFAULT 0,
    created_at_us BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_commands_org_created
    ON sync_commands (organization_id, created_at_us DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_commands_org_idem
    ON sync_commands (organization_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS sync_command_targets (
    organization_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    department_id TEXT,
    extension_version TEXT,
    protocol_version INTEGER,
    status TEXT NOT NULL,
    wait_reason TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    lease_generation INTEGER NOT NULL DEFAULT 0,
    lease_until TEXT,
    lease_until_us BIGINT,
    claim_request_id TEXT,
    last_progress_seq INTEGER NOT NULL DEFAULT 0,
    next_retry_at_us BIGINT NOT NULL DEFAULT 0,
    high_water_seq BIGINT,
    target_count INTEGER,
    accepted_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    pending_count INTEGER,
    in_flight_count INTEGER,
    quarantined_count INTEGER NOT NULL DEFAULT 0,
    dead_letter_count INTEGER NOT NULL DEFAULT 0,
    missing_count INTEGER NOT NULL DEFAULT 0,
    reconcile_summary_json TEXT,
    sync_session_id TEXT,
    last_error_code TEXT,
    last_contact_at TEXT,
    last_contact_at_us BIGINT,
    finish_digest TEXT,
    updated_at TEXT NOT NULL,
    updated_at_us BIGINT NOT NULL,
    terminal_at TEXT,
    PRIMARY KEY (organization_id, command_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_targets_claim
    ON sync_command_targets (organization_id, installation_id, status, next_retry_at_us);
CREATE INDEX IF NOT EXISTS idx_sync_targets_cmd_status
    ON sync_command_targets (organization_id, command_id, status);
CREATE INDEX IF NOT EXISTS idx_sync_targets_lease
    ON sync_command_targets (status, lease_until_us);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_targets_active_device
    ON sync_command_targets (organization_id, installation_id)
    WHERE status IN ('leased', 'running');

CREATE TABLE IF NOT EXISTS sync_command_events (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    installation_id TEXT,
    event_kind TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    from_status TEXT,
    to_status TEXT,
    lease_generation INTEGER,
    sync_session_id TEXT,
    reason_code TEXT,
    detail_json TEXT,
    created_at TEXT NOT NULL,
    created_at_us BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_cmd_events_cmd
    ON sync_command_events (organization_id, command_id, created_at_us DESC);

CREATE TABLE IF NOT EXISTS sync_global_leases (
    slot_key TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    lease_generation INTEGER NOT NULL,
    expires_at_us BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_global_leases_exp
    ON sync_global_leases (expires_at_us);

-- Phase 12.4 W11 partial & composite analytics indexes (PG16 + SQLite)
CREATE INDEX IF NOT EXISTS idx_events_org_opened_occurred_us
    ON telemetry_events (organization_id, occurred_at_us)
    WHERE event_type = 'workflow.opened';
CREATE INDEX IF NOT EXISTS idx_events_org_inelig_occurred_us
    ON telemetry_events (organization_id, occurred_at_us)
    WHERE measurement_eligible = 0;
CREATE INDEX IF NOT EXISTS idx_batches_org_inst_received_us
    ON telemetry_batches (organization_id, installation_id, received_at_us);
