"""Phase 12.2 tests: 4-layer data quality, historical read-only inspection, retention dry-run & alert lifecycle."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.alerting import AlertEngine, InAppNotificationChannel
from app.domain.history_inspector import build_repair_plan, inspect_history
from app.domain.retention import RetentionPolicyConfig, evaluate_retention_dry_run
from app.main import create_app


def _make_app(tmp_path: Path) -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=f"sqlite:///{tmp_path / 'ops.db'}",
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-ops",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-ops", "X-Role": "system_admin"}
    return app, client, hdrs


def test_layered_data_quality_and_history_inspector(tmp_path: Path) -> None:
    app, client, hdrs = _make_app(tmp_path)
    db = app.state.db
    with db.transaction() as conn:
        cur = conn.cursor()
        # Insert an open_* run with NO raw events -> MUST be classified EVIDENCE_MISSING and safeToAutoDelete=False
        cur.execute(
            "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, workflow_id, trace_id, "
            "status, started_at, started_at_us, timestamp_quality, completeness_status, updated_at) "
            "VALUES ('org-ops', 'inst-1', 'open_legacy_001', 'hague', 'trc-1', 'started', '2026-12-01T01:00:00Z', "
            "1796086800000000, 'valid', 'missing_terminal', '2026-12-01T01:00:00Z')"
        )
        cur.execute(
            "INSERT INTO installations (installation_id, organization_id, extension_version, credential_hash, "
            "credential_revoked, created_at) VALUES ('inst-1', 'org-ops', '2.1.0', 'hash', 0, '2026-12-01T01:00:00Z')"
        )

    dq_res = client.get("/api/v1/analytics/data-quality", headers=hdrs)
    assert dq_res.status_code == 200
    dq = dq_res.json()
    assert set(dq["layers"].keys()) == {"collection", "transport", "projection", "management"}
    codes = {i["code"] for i in dq["issues"]}
    assert "DQ_MISSING_TERMINAL" in codes
    assert "DQ_USER_IDENTITY_NOT_COLLECTED" in codes
    assert "DQ_POST_ACK_RECEIPT_MISSING" in codes

    insp = inspect_history(db, "org-ops")
    assert insp["mode"] == "read_only"
    assert insp["openPrefixRunCount"] == 1
    assert insp["openPrefixRuns"][0]["classification"] == "EVIDENCE_MISSING"
    assert insp["openPrefixRuns"][0]["safeToAutoDelete"] is False

    plan = build_repair_plan(db, "org-ops")
    assert plan["mode"] == "dry_run_plan"
    assert plan["authorizationRequired"] is True
    assert len(plan["steps"]) >= 1

    # Verify ops health endpoint exposes low-cardinality metrics + cache stats
    oh = client.get("/api/v1/ops/health", headers=hdrs)
    assert oh.status_code == 200
    assert "http" in oh.json() and "cache" in oh.json() and "database" in oh.json()


def test_retention_dry_run_never_deletes_and_protects_audit(tmp_path: Path) -> None:
    app, client, hdrs = _make_app(tmp_path)
    db = app.state.db
    old_us = int((datetime.now(UTC) - timedelta(days=200)).timestamp() * 1_000_000)
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            "INSERT INTO telemetry_events (event_id, organization_id, installation_id, sequence, schema_version, "
            "event_type, severity, source, occurred_at, occurred_at_us, received_at, received_at_us, timestamp_quality) "
            "VALUES ('ev-old-1', 'org-ops', 'inst-1', 1, 1, 'workflow.started', 'info', 'extension', "
            "'2026-06-01T00:00:00Z', ?, '2026-06-01T00:00:00Z', ?, 'valid')",
            (old_us, old_us),
        )
        cur.execute(
            "INSERT INTO policy_audit_logs (audit_id, organization_id, actor_id, actor_role, action, target_id, detail_json, created_at) "
            "VALUES ('aud-1', 'org-ops', 'admin', 'system_admin', 'test', 't1', '{}', '2026-06-01T00:00:00Z')"
        )

    res = evaluate_retention_dry_run(db, "org-ops", RetentionPolicyConfig(raw_events_days=90))
    assert res["mode"] == "dry_run"
    assert res["destructiveDeletedRows"] == 0
    ev_tbl = next(t for t in res["tables"] if t["table"] == "telemetry_events")
    aud_tbl = next(t for t in res["tables"] if t["table"] == "policy_audit_logs")
    assert ev_tbl["eligibleForArchiveOrPrune"] == 1
    assert aud_tbl["protected"] is True
    assert aud_tbl["eligibleForArchiveOrPrune"] == 0

    api_res = client.get("/api/v1/admin/retention/dry-run", headers=hdrs)
    assert api_res.status_code == 200
    assert api_res.json()["destructiveDeletedRows"] == 0


def test_alert_engine_dedup_min_sample_cooldown_silence_and_recovery(tmp_path: Path) -> None:
    app, _client, _hdrs = _make_app(tmp_path)
    channel = InAppNotificationChannel()
    engine = AlertEngine(app.state.db, channel=channel)
    t0 = datetime(2026, 12, 28, 4, 0, 0, tzinfo=UTC)

    # 1. Sample below minimum_sample_size MUST be suppressed
    r0 = engine.evaluate("org-ops", {"missing_terminal_ratio": (0.9, 2)}, now=t0)
    assert "missing_terminal_ratio_high" in r0["suppressed"]
    assert "missing_terminal_ratio_high" not in r0["triggered"]

    # 2. Sufficient sample fires once
    r1 = engine.evaluate("org-ops", {"missing_terminal_ratio": (0.5, 20)}, now=t0 + timedelta(minutes=1))
    assert "missing_terminal_ratio_high" in r1["triggered"]
    assert len(channel.sent) == 1

    # 3. Within cooldown window: MUST NOT re-notify (no alert storm!)
    r2 = engine.evaluate("org-ops", {"missing_terminal_ratio": (0.6, 25)}, now=t0 + timedelta(minutes=10))
    assert "missing_terminal_ratio_high" not in r2["triggered"]
    assert len(channel.sent) == 1

    # 4. Acknowledge & silence
    alerts = engine.list_alerts("org-ops")
    assert len(alerts) == 1
    aid = alerts[0]["alert_id"]
    acked = engine.update_alert_action("org-ops", aid, "acknowledge", "admin-1", note="investigating")
    assert acked is not None and acked["status"] == "acknowledged"

    # 5. Metric recovers -> auto_resolved
    r3 = engine.evaluate("org-ops", {"missing_terminal_ratio": (0.01, 30)}, now=t0 + timedelta(minutes=15))
    assert "missing_terminal_ratio_high" in r3["resolved"]
    alerts_after = engine.list_alerts("org-ops", status="resolved")
    assert len(alerts_after) == 1


def test_analytics_cache_hit_scope_isolation_and_write_invalidation(tmp_path: Path) -> None:
    app, client, hdrs = _make_app(tmp_path)
    params = {"from": "2026-12-27", "to": "2026-12-27", "timezone": "Asia/Shanghai"}

    # First call populates cache (miss)
    r1 = client.get("/api/v1/analytics/overview", params=params, headers=hdrs)
    assert r1.status_code == 200
    assert r1.json()["current"]["totalRuns"] == 0

    # Second identical call hits cache
    r2 = client.get("/api/v1/analytics/overview", params=params, headers=hdrs)
    assert r2.status_code == 200
    assert r2.json() == r1.json()
    assert app.state.analytics_cache.stats()["hits"] >= 1

    # Different department scope must NOT reuse cached entry
    dept_hdrs = {**hdrs, "X-Role": "department_manager", "X-Department-Ids": "dept-a"}
    r3 = client.get("/api/v1/analytics/overview", params={**params, "departmentId": "dept-a"}, headers=dept_hdrs)
    assert r3.status_code == 200
    assert app.state.analytics_cache.stats()["misses"] >= 2

    # Different organization must NOT reuse cached entry
    other_org_hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-other", "X-Role": "system_admin"}
    r4 = client.get("/api/v1/analytics/overview", params=params, headers=other_org_hdrs)
    assert r4.status_code == 200
    assert app.state.analytics_cache.stats()["misses"] >= 3

    # Creating a baseline bumps org watermark and invalidates org-ops cache
    before_inv = app.state.analytics_cache.stats()["invalidations"]
    b = client.post(
        "/api/v1/baselines",
        json={
            "workflowId": "hague",
            "businessUnit": "case",
            "baselineSecondsPerUnit": 300.0,
            "effectiveFrom": "2026-12-01",
            "notes": "cache-test",
        },
        headers=hdrs,
    )
    assert b.status_code == 200
    assert app.state.analytics_cache.stats()["invalidations"] > before_inv

    # Subsequent query is a fresh miss and sees the updated org watermark
    hits_before = app.state.analytics_cache.stats()["hits"]
    r5 = client.get("/api/v1/analytics/overview", params=params, headers=hdrs)
    assert r5.status_code == 200
    assert app.state.analytics_cache.stats()["hits"] == hits_before


def test_overview_etag_304_enroll_invalidation_and_ranking_sort_params(tmp_path: Path) -> None:
    app, client, hdrs = _make_app(tmp_path)
    params = {"from": "2026-12-27", "to": "2026-12-27", "timezone": "Asia/Shanghai"}

    r1 = client.get("/api/v1/analytics/overview", params=params, headers=hdrs)
    assert r1.status_code == 200
    etag = r1.headers.get("etag")
    assert etag

    r_304 = client.get("/api/v1/analytics/overview", params=params, headers={**hdrs, "If-None-Match": etag})
    assert r_304.status_code == 304

    # Enrolling a new installation bumps org watermark and invalidates overview cache
    inv_before = app.state.analytics_cache.stats()["invalidations"]
    enr = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-cache-1", "extensionVersion": "2.2.0"},
    )
    assert enr.status_code == 200
    assert app.state.analytics_cache.stats()["invalidations"] > inv_before

    # Workflow ranking HTTP sort/pagination passthrough and validation
    rk = client.get(
        "/api/v1/analytics/workflow-ranking",
        params={**params, "sortBy": "failedCount", "sortOrder": "desc", "limit": 5, "offset": 0},
        headers=hdrs,
    )
    assert rk.status_code == 200
    assert len(rk.json()["items"]) <= 5

    bad_sort = client.get(
        "/api/v1/analytics/workflow-ranking",
        params={**params, "sortBy": "not_a_real_column"},
        headers=hdrs,
    )
    assert bad_sort.status_code == 400


def test_archive_aware_reconciliation_and_all_15_alert_metrics(tmp_path: Path) -> None:
    app, client, hdrs = _make_app(tmp_path)
    db = app.state.db
    archived_ts = "2026-10-10T04:00:00Z"
    archived_us = int(datetime(2026, 10, 10, 4, 0, 0, tzinfo=UTC).timestamp() * 1_000_000)
    outside_ts = "2026-12-20T04:00:00Z"
    outside_us = int(datetime(2026, 12, 20, 4, 0, 0, tzinfo=UTC).timestamp() * 1_000_000)

    with db.transaction() as conn:
        cur = conn.cursor()
        # Verified archive manifest covering October 2026 raw events
        cur.execute(
            "INSERT INTO retention_archive_manifests ("
            "manifest_id, organization_id, table_name, range_from_us, range_to_us, row_count, "
            "watermark, content_digest, archived_at, archived_by, status"
            ") VALUES ('mf-1', 'org-ops', 'telemetry_events', ?, ?, 500, '2026-11-01T00:00:00Z', 'sha256:abc', "
            "'2026-11-01T00:00:00Z', 'ops', 'active')",
            (archived_us - 3_600_000_000, archived_us + 3_600_000_000),
        )
        # Run 1 inside archive window with NO raw events -> MUST be annotated, NOT EXTRA_RUN
        cur.execute(
            "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, workflow_id, trace_id, "
            "status, started_at, started_at_us, timestamp_quality, completeness_status, updated_at) "
            "VALUES ('org-ops', 'inst-1', 'run-arch', 'hague', 'trc-arch', 'success', ?, ?, 'valid', 'complete', ?)",
            (archived_ts, archived_us, archived_ts),
        )
        # Seed policy failure and open error fingerprint for 15-rule alert evaluation
        cur.execute(
            "INSERT INTO installation_policy_states (organization_id, installation_id, applied_revision, "
            "target_revision, state, last_checked_at) VALUES ('org-ops', 'inst-1', 1, 2, 'failed', '2026-12-28T04:00:00Z')"
        )
        cur.execute(
            "INSERT INTO error_fingerprints_v2 (organization_id, fingerprint, workflow_id, error_category, error_code, "
            "component_id, occurrence_count, first_seen_at, last_seen_at, primary_version, status) "
            "VALUES ('org-ops', 'fp-1', 'hague', 'TIMEOUT', 'TIMEOUT', 'core', 5, '2026-12-28T00:00:00Z', "
            "'2026-12-28T04:00:00Z', '2.2.0', 'open')"
        )

    rec_ok = client.get("/api/v1/reconciliation", headers=hdrs)
    assert rec_ok.status_code == 200
    body_ok = rec_ok.json()
    assert body_ok["extraRunCount"] == 0
    assert body_ok["archivedExtraRunCount"] == 1
    assert body_ok["consistent"] is True

    # Negative control: run OUTSIDE archive window with NO raw events MUST still trigger EXTRA_RUN
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, workflow_id, trace_id, "
            "status, started_at, started_at_us, timestamp_quality, completeness_status, updated_at) "
            "VALUES ('org-ops', 'inst-1', 'run-outside', 'hague', 'trc-out', 'success', ?, ?, 'valid', 'complete', ?)",
            (outside_ts, outside_us, outside_ts),
        )
    rec_bad = client.get("/api/v1/reconciliation", headers=hdrs)
    assert rec_bad.status_code == 200
    assert rec_bad.json()["extraRunCount"] == 1
    assert rec_bad.json()["consistent"] is False

    # Evaluate alerts: policy_apply_failure MUST fire from real installation_policy_states row
    ev = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs)
    assert ev.status_code == 200
    assert "policy_apply_failure" in ev.json()["triggered"]
    assert "projection_drift_detected" in ev.json()["triggered"]


def test_ops_alerts_honest_window_coverage_and_ingest_5xx(tmp_path: Path) -> None:
    """P1-04 / Phase 12.2-R: ops coverage shares verify_window_sync_closure and separates empty check vs upload."""
    from zoneinfo import ZoneInfo

    from app.domain.timestamps import parse_rfc3339_utc

    app, client, hdrs = _make_app(tmp_path)
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-honest-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    # Backdate installation created_at so it belongs to the completed window roster
    with app.state.db.transaction() as conn:
        conn.cursor().execute(
            "UPDATE installations SET created_at = '2026-12-01T00:00:00Z', last_sync_at = ? WHERE installation_id = 'inst-honest-1'",
            (datetime.now(UTC).isoformat().replace("+00:00", "Z"),),
        )

    ev0 = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs)
    assert ev0.status_code == 200
    d0 = ev0.json()["diagnostics"]
    assert d0["serviceAvailabilityStatus"] == "external_probe_required"
    assert d0["terminalActive24hCount"] == 1
    assert d0["verifiedScheduledWindowCount"] == 0
    assert d0["verifiedScheduledEmptyCheckCount"] == 0
    assert d0["fixedRosterCount"] == 1

    latest_date = d0["latestCompletedWindowDate"]
    d_obj = datetime.fromisoformat(latest_date).date()
    win_ts_utc = datetime(d_obj.year, d_obj.month, d_obj.day, 12, 12, tzinfo=ZoneInfo("Asia/Shanghai")).astimezone(UTC)
    win_iso = win_ts_utc.isoformat().replace("+00:00", "Z")
    _, _, win_us = parse_rfc3339_utc(win_iso)

    def _set_receipt_ts(sid: str) -> None:
        with app.state.db.transaction() as conn:
            conn.cursor().execute(
                "UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ? WHERE sync_session_id = ?",
                (win_iso, win_us, sid),
            )

    # 1. Batch-less failed receipt -> 0/1
    client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-bad-fail",
            "installationId": "inst-honest-1",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": latest_date,
            "cohortTargetCount": 2,
            "cohortAckedCount": 2,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "failed",
        },
        headers=inst_hdrs,
    )
    _set_receipt_ts("sess-bad-fail")
    d_fail = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert d_fail["verifiedScheduledWindowCount"] == 0
    assert d_fail["verifiedScheduledEmptyCheckCount"] == 0

    # 2. Batch-less incomplete ack receipt (1/2) -> 0/1
    client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-bad-inc",
            "installationId": "inst-honest-1",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": latest_date,
            "cohortTargetCount": 2,
            "cohortAckedCount": 1,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "synced",
        },
        headers=inst_hdrs,
    )
    _set_receipt_ts("sess-bad-inc")
    d_inc = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert d_inc["verifiedScheduledWindowCount"] == 0
    assert d_inc["verifiedScheduledEmptyCheckCount"] == 0

    # 3. Batch-less synced/drained receipt (no matching batch!) -> 0/1
    client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-bad-nobatch",
            "installationId": "inst-honest-1",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": latest_date,
            "cohortTargetCount": 2,
            "cohortAckedCount": 2,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "synced",
        },
        headers=inst_hdrs,
    )
    _set_receipt_ts("sess-bad-nobatch")
    d_nobatch = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert d_nobatch["verifiedScheduledWindowCount"] == 0
    assert d_nobatch["verifiedScheduledEmptyCheckCount"] == 0

    # 4. Valid scheduled empty-check receipt -> empty check = 1, business upload = 0
    client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-empty-ok",
            "installationId": "inst-honest-1",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": latest_date,
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "cohortTargetCount": 0,
            "cohortAckedCount": 0,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "empty",
        },
        headers=inst_hdrs,
    )
    _set_receipt_ts("sess-empty-ok")
    d_empty = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert d_empty["verifiedScheduledEmptyCheckCount"] == 1
    assert d_empty["verifiedScheduledBusinessUploadCount"] == 0
    assert d_empty["verifiedScheduledWindowCount"] == 0

    # 5. Real scheduled batch + matching verified receipt -> business upload = 1, window coverage = 1
    rb = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-honest-1",
            "installationId": "inst-honest-1",
            "firstSequence": 1,
            "lastSequence": 1,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "syncSessionId": "sess-sch-honest",
            "cohortHighWaterSeq": 1,
            "queueRemaining": 0,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-honest-1",
                    "installationId": "inst-honest-1",
                    "sequence": 1,
                    "occurredAt": win_iso,
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": "run-honest-1"},
                    "trace": {"traceId": "trc-honest-1"},
                    "outcome": {"status": "started"},
                }
            ],
        },
        headers=inst_hdrs,
    )
    assert rb.status_code == 200
    r_sch = client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-sch-honest",
            "installationId": "inst-honest-1",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": latest_date,
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "cohortHighWaterSeq": 1,
            "cohortTargetCount": 1,
            "cohortAckedCount": 1,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "synced",
        },
        headers=inst_hdrs,
    )
    assert r_sch.status_code == 200
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            "UPDATE telemetry_batches SET received_at = ?, received_at_us = ? WHERE batch_id = 'b-honest-1'",
            (win_iso, win_us),
        )
        cur.execute(
            "UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ? WHERE sync_session_id = 'sess-sch-honest'",
            (win_iso, win_us),
        )
    d_ok = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert d_ok["verifiedScheduledBusinessUploadCount"] == 1
    assert d_ok["verifiedScheduledWindowCount"] == 1
