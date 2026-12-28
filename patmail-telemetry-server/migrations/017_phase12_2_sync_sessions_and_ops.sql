-- PatMail Observability Center - Phase 12.2
-- Additive, idempotent migration preserving all historical rows.
-- NOTE: Do NOT create an index on workflow_runs_v2 whose leading columns are
-- (organization_id, started_at_us) on PostgreSQL — test_phase10_3r52f_pg16_explain.py
-- verifies idx_runs_v2_org_started_us is selected for plain org+time scans.

-- 1. Dimension-specific analytics indexes
-- NOTE: idx_runs_v2_org_*_started_us and idx_biz_ops_org_last_wf_outcome are created
-- inside Database.ensure_phase12_2_schema() after ensure_phase10_3r52f_schema() guarantees
-- started_at_us and last_occurred_at_us columns exist on fresh PostgreSQL databases.

-- 2. Sync session & retry origin columns on telemetry_batches (additive, nullable)
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS sync_session_id TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS root_trigger TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS parent_sync_session_id TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS retry_of_session_id TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS policy_revision INTEGER;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS effective_window_start TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS effective_window_end TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS effective_timezone TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS cohort_high_water_seq BIGINT;

-- 3. Post-ACK sync session receipts (lightweight, idempotent, separate from business events)
CREATE TABLE IF NOT EXISTS telemetry_sync_sessions (
    organization_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    sync_session_id TEXT NOT NULL,
    policy_id TEXT,
    policy_revision INTEGER,
    trigger TEXT NOT NULL,
    root_trigger TEXT,
    parent_sync_session_id TEXT,
    retry_of_session_id TEXT,
    window_date TEXT,
    window_start TEXT,
    window_end TEXT,
    window_timezone TEXT,
    started_at TEXT,
    completed_at TEXT,
    cohort_high_water_seq BIGINT,
    cohort_target_count INTEGER,
    cohort_acked_count INTEGER,
    cohort_pending_count INTEGER,
    cohort_quarantined_count INTEGER,
    claimed_count INTEGER NOT NULL DEFAULT 0,
    accepted_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    permanently_rejected_count INTEGER NOT NULL DEFAULT 0,
    retryable_rejected_count INTEGER NOT NULL DEFAULT 0,
    pending_count INTEGER,
    in_flight_count INTEGER,
    quarantined_count INTEGER,
    dead_letter_count INTEGER,
    locally_acknowledged_count INTEGER,
    queue_snapshot_stage TEXT NOT NULL DEFAULT 'after_ack_commit',
    queue_snapshot_at TEXT,
    queue_state TEXT NOT NULL DEFAULT 'unknown',
    result TEXT NOT NULL DEFAULT 'unknown',
    error_code TEXT,
    received_at TEXT NOT NULL,
    received_at_us BIGINT NOT NULL,
    PRIMARY KEY (organization_id, installation_id, sync_session_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_sessions_org_inst_received
    ON telemetry_sync_sessions (organization_id, installation_id, received_at_us DESC);

-- 4. Operational alerts (dedup, cooldown, recovery, ack/silence audit)
CREATE TABLE IF NOT EXISTS operational_alerts (
    alert_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    severity TEXT NOT NULL,
    scope TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    observed_value DOUBLE PRECISION,
    threshold_value DOUBLE PRECISION,
    sample_size INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    consecutive_ok INTEGER NOT NULL DEFAULT 0,
    remediation TEXT,
    first_triggered_at TEXT NOT NULL,
    last_evaluated_at TEXT NOT NULL,
    last_notified_at TEXT,
    resolved_at TEXT,
    acknowledged_by TEXT,
    acknowledged_at TEXT,
    silenced_until TEXT,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_alerts_org_dedup
    ON operational_alerts (organization_id, dedup_key);
CREATE INDEX IF NOT EXISTS idx_ops_alerts_org_status
    ON operational_alerts (organization_id, status, severity);

CREATE TABLE IF NOT EXISTS operational_alert_events (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    alert_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT,
    note TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_alert_events_alert
    ON operational_alert_events (organization_id, alert_id, created_at DESC);

-- 5. Retention archive manifests (prevents false EXTRA_RUN after raw event archival)
CREATE TABLE IF NOT EXISTS retention_archive_manifests (
    manifest_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    table_name TEXT NOT NULL,
    range_from_us BIGINT NOT NULL,
    range_to_us BIGINT NOT NULL,
    row_count BIGINT NOT NULL,
    watermark TEXT,
    content_digest TEXT NOT NULL,
    archived_at TEXT NOT NULL,
    archived_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
);

CREATE INDEX IF NOT EXISTS idx_retention_manifests_org_range
    ON retention_archive_manifests (organization_id, table_name, range_from_us, range_to_us);

-- 6. Backup verification records (for ops self-monitoring)
CREATE TABLE IF NOT EXISTS backup_verification_records (
    record_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    backup_id TEXT NOT NULL,
    verified_at TEXT NOT NULL,
    duration_ms INTEGER,
    size_bytes BIGINT,
    baseline_matched INTEGER NOT NULL DEFAULT 0,
    details_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_backup_verif_org_time
    ON backup_verification_records (organization_id, verified_at DESC);

-- 7. Org cache invalidation watermarks
CREATE TABLE IF NOT EXISTS org_cache_watermarks (
    organization_id TEXT PRIMARY KEY,
    version BIGINT NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);
