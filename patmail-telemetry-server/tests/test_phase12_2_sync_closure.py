"""Phase 12.2 tests: sync session receipts, retry origin preservation, dynamic window & pilot observer."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.sync_window import DEFAULT_WINDOW_DEFINITION, WindowDefinition, resolve_effective_window
from app.main import create_app


def _make_app(tmp_path: Path) -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=f"sqlite:///{tmp_path / 'sync.db'}",
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-sync",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-sync", "X-Role": "system_admin"}
    return app, client, hdrs


def test_window_definition_boundaries_and_validation() -> None:
    from datetime import UTC, datetime

    w = DEFAULT_WINDOW_DEFINITION.validate()
    assert w.window_start == "12:00"
    assert w.window_end == "14:00"
    # [12:00, 14:00) Asia/Shanghai -> [04:00, 06:00) UTC
    assert not w.contains(datetime(2026, 12, 28, 3, 59, 59, tzinfo=UTC), "2026-12-28")
    assert w.contains(datetime(2026, 12, 28, 4, 0, 0, tzinfo=UTC), "2026-12-28")
    assert w.contains(datetime(2026, 12, 28, 5, 59, 59, tzinfo=UTC), "2026-12-28")
    assert not w.contains(datetime(2026, 12, 28, 6, 0, 0, tzinfo=UTC), "2026-12-28")

    custom = resolve_effective_window(
        {"policyId": "p2", "revision": 5, "sync": {"windowStart": "11:30", "windowEnd": "13:00", "timezone": "Asia/Shanghai"}}
    )
    assert custom.policy_revision == 5
    assert custom.contains(datetime(2026, 12, 28, 3, 30, 0, tzinfo=UTC), "2026-12-28")
    assert not custom.contains(datetime(2026, 12, 28, 5, 0, 0, tzinfo=UTC), "2026-12-28")

    try:
        WindowDefinition("bad", 1, "Asia/Shanghai", "23:00", "01:00").validate()
        raise AssertionError("Expected cross-midnight window rejection")
    except ValueError as exc:
        assert "CROSS_MIDNIGHT" in str(exc)


def test_sync_session_receipt_idempotency_and_manual_retry_origin(tmp_path: Path) -> None:
    _app, client, hdrs = _make_app(tmp_path)
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-sync-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    # Upload a manual->retry batch (must NOT be classified as scheduled_verified!)
    batch = {
        "protocolVersion": 1,
        "batchId": "b-man-retry-1",
        "installationId": "inst-sync-1",
        "firstSequence": 1,
        "lastSequence": 2,
        "syncTrigger": "retry",
        "rootTrigger": "manual",
        "syncSessionId": "sess-1",
        "parentSyncSessionId": "sess-0",
        "policyRevision": 2,
        "effectiveWindow": {"timezone": "Asia/Shanghai", "windowStart": "12:00", "windowEnd": "14:00"},
        "cohortHighWaterSeq": 2,
        "queueRemaining": 0,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-mr-1",
                "installationId": "inst-sync-1",
                "sequence": 1,
                "occurredAt": "2026-12-28T04:10:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-mr-1"},
                "trace": {"traceId": "trc-mr-1"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-mr-2",
                "installationId": "inst-sync-1",
                "sequence": 2,
                "occurredAt": "2026-12-28T04:10:05Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-mr-1"},
                "trace": {"traceId": "trc-mr-1"},
                "outcome": {"status": "success", "durationMs": 5000},
            },
        ],
    }
    res = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
    assert res.status_code == 200

    # Before post-ACK receipt: postAckReceiptVerified MUST be False
    rec_before = client.get("/api/v1/reconciliation?installationId=inst-sync-1", headers=hdrs).json()
    wse_b = rec_before["windowSyncEvidence"]
    assert wse_b["triggerEvidenceStatus"] == "manual_only"
    assert wse_b["hasScheduledSync"] is False
    assert wse_b["postAckReceiptVerified"] is False

    # Post-ACK receipt submission (idempotent!)
    receipt = {
        "syncSessionId": "sess-1",
        "installationId": "inst-sync-1",
        "policyId": "pol-1",
        "policyRevision": 2,
        "trigger": "retry",
        "rootTrigger": "manual",
        "parentSyncSessionId": "sess-0",
        "windowDate": "2026-12-28",
        "windowStart": "12:00",
        "windowEnd": "14:00",
        "windowTimezone": "Asia/Shanghai",
        "cohortHighWaterSeq": 2,
        "cohortTargetCount": 2,
        "cohortAckedCount": 2,
        "cohortPendingCount": 0,
        "cohortQuarantinedCount": 0,
        "claimedCount": 2,
        "acceptedCount": 2,
        "duplicateCount": 0,
        "pendingCount": 0,
        "inFlightCount": 0,
        "quarantinedCount": 0,
        "locallyAcknowledgedCount": 2,
        "queueSnapshotStage": "after_ack_commit",
        "queueSnapshotAt": "2026-12-28T04:10:06Z",
        "queueState": "drained",
        "result": "synced",
    }
    r1 = client.post("/api/v1/telemetry/sync-sessions", json=receipt, headers=inst_hdrs)
    assert r1.status_code == 200 and r1.json()["duplicate"] is False
    r2 = client.post("/api/v1/telemetry/sync-sessions", json=receipt, headers=inst_hdrs)
    assert r2.status_code == 200 and r2.json()["duplicate"] is True

    # Unauthorized receipt rejected
    r_bad = client.post("/api/v1/telemetry/sync-sessions", json=receipt)
    assert r_bad.status_code == 401

    rec_after = client.get("/api/v1/reconciliation?installationId=inst-sync-1", headers=hdrs).json()
    wse_a = rec_after["windowSyncEvidence"]
    assert wse_a["postAckReceiptVerified"] is True
    assert wse_a["postAckQueueState"] == "drained"
    assert wse_a["postAckCohortDrained"] is True
    assert wse_a["triggerEvidenceStatus"] == "manual_only"  # still manual_only!

    # Installation detail exposes recentSyncSessions
    det = client.get("/api/v1/installations/inst-sync-1", headers=hdrs).json()
    assert len(det["recentSyncSessions"]) == 1
    assert det["recentSyncSessions"][0]["root_trigger"] == "manual"


def test_pilot_observer_dynamic_window_and_server_received_only() -> None:
    pilot_path = Path(__file__).resolve().parents[2] / "deploy" / "observability" / "pilot.py"
    spec = importlib.util.spec_from_file_location("pilot_mod", pilot_path)
    assert spec and spec.loader
    pilot = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pilot)

    ws, we = pilot._shanghai_window_bounds("2026-12-28", "11:30", "13:00", "Asia/Shanghai")
    assert (we - ws).total_seconds() == 5400

    cov = pilot._classify_device_coverage(
        [
            {
                "installation_id": "d1",
                "credential_revoked": 0,
                "healthStatus": "healthy",
                "last_received_at": "2026-12-28T04:15:00Z",
            }
        ],
        [],
        target_date="2026-12-28",
        per_device_metrics={
            "d1": {
                "scopeVerified": True,
                "consistent": True,
                "driftCount": 0,
                "hasScheduledSync": True,
                "triggerEvidenceStatus": "scheduled_verified",
                "serverReceived": True,
                "postAckReceiptVerified": False,
                "queueState": "unknown",
            }
        },
    )
    assert cov["byDevice"]["d1"] == "server_received_only"


def _load_pilot_module() -> Any:
    pilot_path = Path(__file__).resolve().parents[2] / "deploy" / "observability" / "pilot.py"
    spec = importlib.util.spec_from_file_location("pilot_mod_p122_strict", pilot_path)
    assert spec and spec.loader
    pilot = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pilot)
    return pilot


def test_strict_observe_window_all_counterexamples(tmp_path: Path, monkeypatch: Any) -> None:
    """P1-01 end-to-end: real SQLite -> FastAPI TestClient -> pilot.cmd_observe_window across all 7 scenarios."""
    import argparse
    import json
    from datetime import UTC, datetime

    from app.domain.timestamps import parse_rfc3339_utc

    pilot = _load_pilot_module()

    def _run_scenario(
        name: str,
        *,
        sync_trigger: str,
        root_trigger: str | None = None,
        batch_session_id: str | None = "sess-a",
        receipt_session_id: str | None = None,
        receipt_queue_state: str = "drained",
        receipt_pending: int = 0,
        receipt_cohort_pending: int = 0,
        receipt_root_trigger: str = "scheduled",
        queue_remaining: int = 0,
    ) -> tuple[int, dict[str, Any]]:
        app, client, hdrs = _make_app(tmp_path / name)
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs).json()
        inst = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "inst-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
        ).json()
        inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

        batch: dict[str, Any] = {
            "protocolVersion": 1,
            "batchId": f"b-{name}",
            "installationId": "inst-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": sync_trigger,
            "queueRemaining": queue_remaining,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{name}-1",
                    "installationId": "inst-1",
                    "sequence": 1,
                    "occurredAt": "2026-12-28T04:05:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": f"run-{name}"},
                    "trace": {"traceId": f"trc-{name}"},
                    "outcome": {"status": "started"},
                },
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{name}-2",
                    "installationId": "inst-1",
                    "sequence": 2,
                    "occurredAt": "2026-12-28T04:05:05Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": f"run-{name}"},
                    "trace": {"traceId": f"trc-{name}"},
                    "outcome": {"status": "success", "durationMs": 5000},
                },
            ],
        }
        if root_trigger is not None:
            batch["rootTrigger"] = root_trigger
        if batch_session_id is not None:
            batch["syncSessionId"] = batch_session_id
        r_b = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
        assert r_b.status_code == 200, r_b.text

        recv_iso = "2026-12-28T04:12:00Z"
        _, _, recv_us = parse_rfc3339_utc(recv_iso)
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                app.state.db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ?"),
                (recv_iso, recv_us),
            )
            cur.execute(
                app.state.db.adapt_sql("UPDATE installations SET last_received_at = ?, last_sync_at = ?"),
                (recv_iso, recv_iso),
            )

        if receipt_session_id is not None:
            rcpt_iso = "2026-12-28T04:12:05Z"
            _, _, rcpt_us = parse_rfc3339_utc(rcpt_iso)
            r_s = client.post(
                "/api/v1/telemetry/sync-sessions",
                json={
                    "syncSessionId": receipt_session_id,
                    "installationId": "inst-1",
                    "policyId": "enterprise-default",
                    "policyRevision": 0,
                    "trigger": "scheduled",
                    "rootTrigger": receipt_root_trigger,
                    "windowDate": "2026-12-28",
                    "windowStart": "12:00",
                    "windowEnd": "14:00",
                    "windowTimezone": "Asia/Shanghai",
                    "cohortHighWaterSeq": 2,
                    "cohortTargetCount": 2,
                    "cohortAckedCount": 2 - receipt_cohort_pending,
                    "cohortPendingCount": receipt_cohort_pending,
                    "cohortQuarantinedCount": 0,
                    "claimedCount": 2,
                    "acceptedCount": 2,
                    "duplicateCount": 0,
                    "pendingCount": receipt_pending,
                    "inFlightCount": 0,
                    "quarantinedCount": 0,
                    "locallyAcknowledgedCount": 2,
                    "queueSnapshotStage": "after_ack_commit",
                    "queueSnapshotAt": rcpt_iso,
                    "queueState": receipt_queue_state,
                    "result": "synced",
                },
                headers=inst_hdrs,
            )
            assert r_s.status_code == 200, r_s.text
            with app.state.db.transaction() as conn:
                conn.cursor().execute(
                    app.state.db.adapt_sql("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?"),
                    (rcpt_iso, rcpt_us),
                )

        def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
            path = url.replace("https://telemetry.test", "")
            r = client.get(path, headers=hdrs)
            assert r.status_code == 200, f"{path} -> {r.status_code}: {r.text}"
            return r.json()

        monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
        monkeypatch.setattr(pilot, "_git_sha", lambda: "sha-p122")
        out = tmp_path / f"obs-{name}.json"
        rc = 0
        for phase, ts_iso in (
            ("pre", "2026-12-28T03:55:00Z"),
            ("window", "2026-12-28T04:15:00Z"),
            ("window", "2026-12-28T05:10:00Z"),
            ("post", "2026-12-28T06:05:00Z"),
        ):
            dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00")).astimezone(UTC)
            monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
            args = argparse.Namespace(
                profile="pilot",
                pilot_id=f"p122-{name}",
                target_alias="gw",
                date="2026-12-28",
                phase=phase,
                server_url="https://telemetry.test",
                token="tok",
                window_start="12:00",
                window_end="14:00",
                timezone="Asia/Shanghai",
                duration_sec=0,
                interval_sec=60,
                expected_device=["inst-1"],
                exclude_device=[],
                exclude_reason="",
                min_window_samples=2,
                min_window_span_sec=1800,
                max_window_gap_sec=3600,
                require_field_ok=(phase == "post"),
                out=str(out),
            )
            rc = pilot.cmd_observe_window(args)
        return rc, json.loads(out.read_text(encoding="utf-8"))

    # 1. scheduled + matching drained receipt -> exit 0
    rc1, st1 = _run_scenario("ok", sync_trigger="scheduled", root_trigger="scheduled", receipt_session_id="sess-a")
    assert rc1 == 0 and st1["status"] == "FIELD_OBSERVED_OK"

    # 2. manual retry -> exit 1 (manual_only)
    rc2, st2 = _run_scenario("man-retry", sync_trigger="retry", root_trigger="manual")
    assert rc2 == 1 and st2["deviceCoverage"]["byDevice"]["inst-1"] == "manual_only"

    # 3. scheduled, NO receipt (even with pre-send queueRemaining=0!) -> exit 1 (server_received_only)
    rc3, st3 = _run_scenario(
        "no-rcpt", sync_trigger="scheduled", root_trigger="scheduled", receipt_session_id=None, queue_remaining=0
    )
    assert rc3 == 1 and st3["deviceCoverage"]["byDevice"]["inst-1"] == "server_received_only"

    # 4. scheduled, receipt has backlog_remaining / cohortPending=1 -> exit 1 (queue_backlog_remaining)
    rc4, st4 = _run_scenario(
        "backlog",
        sync_trigger="scheduled",
        root_trigger="scheduled",
        receipt_session_id="sess-a",
        receipt_queue_state="backlog_remaining",
        receipt_pending=1,
        receipt_cohort_pending=1,
    )
    assert rc4 == 1 and st4["deviceCoverage"]["byDevice"]["inst-1"] == "queue_backlog_remaining"

    # 5. batch belongs to session A, only unrelated session B receipt exists -> exit 1 (receipt_session_mismatch)
    rc5, st5 = _run_scenario(
        "sess-mismatch",
        sync_trigger="scheduled",
        root_trigger="scheduled",
        batch_session_id="sess-a",
        receipt_session_id="sess-b",
    )
    assert rc5 == 1 and st5["deviceCoverage"]["byDevice"]["inst-1"] == "receipt_session_mismatch"

    # 6. catchup only -> exit 1 (catchup_only)
    rc6, st6 = _run_scenario("catchup", sync_trigger="catchup", root_trigger="catchup")
    assert rc6 == 1 and st6["deviceCoverage"]["byDevice"]["inst-1"] == "catchup_only"

    # 7. retry with unknown origin and no receipt -> exit 1 (retry_origin_unknown)
    rc7, st7 = _run_scenario("retry-unk", sync_trigger="retry", root_trigger=None, receipt_session_id=None)
    assert rc7 == 1 and st7["deviceCoverage"]["byDevice"]["inst-1"] == "retry_origin_unknown"

    # 8. stale earlier scheduled session sess-old (drained receipt) + newer scheduled session sess-new (NO receipt) -> exit 1
    app_st, client_st, hdrs_st = _make_app(tmp_path / "stale-sess")
    enr_st = client_st.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs_st).json()
    inst_st = client_st.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-1", "enrollmentToken": enr_st["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    ih_st = {"Authorization": f"Bearer {inst_st['token']}"}
    for idx, (sid, seq, recv_iso) in enumerate(
        (("sess-old", 1, "2026-12-28T04:10:00Z"), ("sess-new", 2, "2026-12-28T04:20:00Z")), start=1
    ):
        rb = client_st.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"b-st-{idx}",
                "installationId": "inst-1",
                "firstSequence": seq,
                "lastSequence": seq,
                "syncTrigger": "scheduled",
                "rootTrigger": "scheduled",
                "syncSessionId": sid,
                "queueRemaining": 0,
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-st-{idx}",
                        "installationId": "inst-1",
                        "sequence": seq,
                        "occurredAt": "2026-12-28T04:05:00Z",
                        "eventType": "workflow.started" if idx == 1 else "workflow.completed",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.2.0"},
                        "workflow": {"workflowId": "hague", "runId": "run-st-1"},
                        "trace": {"traceId": "trc-st-1"},
                        "outcome": {"status": "started" if idx == 1 else "success"},
                    }
                ],
            },
            headers=ih_st,
        )
        assert rb.status_code == 200, rb.text
        _, _, r_us = parse_rfc3339_utc(recv_iso)
        with app_st.state.db.transaction() as conn:
            conn.cursor().execute(
                app_st.state.db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ? WHERE batch_id = ?"),
                (recv_iso, r_us, f"b-st-{idx}"),
            )
    rs_old = client_st.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-old",
            "installationId": "inst-1",
            "policyId": "enterprise-default",
            "policyRevision": 0,
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": "2026-12-28",
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "windowTimezone": "Asia/Shanghai",
            "cohortHighWaterSeq": 1,
            "cohortTargetCount": 1,
            "cohortAckedCount": 1,
            "cohortPendingCount": 0,
            "cohortQuarantinedCount": 0,
            "claimedCount": 1,
            "acceptedCount": 1,
            "duplicateCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "quarantinedCount": 0,
            "locallyAcknowledgedCount": 1,
            "queueSnapshotStage": "after_ack_commit",
            "queueSnapshotAt": "2026-12-28T04:10:05Z",
            "queueState": "drained",
            "result": "synced",
        },
        headers=ih_st,
    )
    assert rs_old.status_code == 200, rs_old.text
    _, _, old_rcpt_us = parse_rfc3339_utc("2026-12-28T04:10:05Z")
    with app_st.state.db.transaction() as conn:
        cur_st = conn.cursor()
        cur_st.execute(
            app_st.state.db.adapt_sql("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?"),
            ("2026-12-28T04:10:05Z", old_rcpt_us),
        )
        cur_st.execute(
            app_st.state.db.adapt_sql("UPDATE installations SET last_received_at = ?, last_sync_at = ?"),
            ("2026-12-28T04:20:00Z", "2026-12-28T04:20:00Z"),
        )
    monkeypatch.setattr(
        pilot,
        "_fetch_json",
        lambda url, token="", timeout=10: client_st.get(url.replace("https://telemetry.test", ""), headers=hdrs_st).json(),
    )
    out_st = tmp_path / "obs-stale-sess.json"
    rc_st = 0
    for phase, ts_iso in (
        ("pre", "2026-12-28T03:55:00Z"),
        ("window", "2026-12-28T04:15:00Z"),
        ("window", "2026-12-28T05:10:00Z"),
        ("post", "2026-12-28T06:05:00Z"),
    ):
        dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00")).astimezone(UTC)
        monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
        rc_st = pilot.cmd_observe_window(
            argparse.Namespace(
                profile="pilot",
                pilot_id="p122-stale-sess",
                target_alias="gw",
                date="2026-12-28",
                phase=phase,
                server_url="https://telemetry.test",
                token="tok",
                window_start="12:00",
                window_end="14:00",
                timezone="Asia/Shanghai",
                duration_sec=0,
                interval_sec=60,
                expected_device=["inst-1"],
                exclude_device=[],
                exclude_reason="",
                min_window_samples=2,
                min_window_span_sec=1800,
                max_window_gap_sec=3600,
                require_field_ok=(phase == "post"),
                out=str(out_st),
            )
        )
    st_stale = json.loads(out_st.read_text(encoding="utf-8"))
    assert rc_st == 1 and st_stale["deviceCoverage"]["byDevice"]["inst-1"] == "receipt_session_mismatch"

    # 9. Valid cohort_drained (cohortPending=0, pending=2 new mid-sync events, inFlight=0) -> exit 0
    rc9, st9 = _run_scenario(
        "cohort-drained-ok",
        sync_trigger="scheduled",
        root_trigger="scheduled",
        receipt_session_id="sess-a",
        receipt_queue_state="cohort_drained",
        receipt_pending=2,
        receipt_cohort_pending=0,
    )
    assert rc9 == 0 and st9["status"] == "FIELD_OBSERVED_OK"

    # 10. Dishonest cohort_drained (cohortPending=1) -> exit 1 (queue_backlog_remaining)
    rc10, st10 = _run_scenario(
        "cohort-drained-bad",
        sync_trigger="scheduled",
        root_trigger="scheduled",
        receipt_session_id="sess-a",
        receipt_queue_state="cohort_drained",
        receipt_pending=1,
        receipt_cohort_pending=1,
    )
    assert rc10 == 1 and st10["deviceCoverage"]["byDevice"]["inst-1"] == "queue_backlog_remaining"


def test_p12_2r_contradictory_and_incomplete_receipts_rejected(tmp_path: Path, monkeypatch: Any) -> None:
    """Phase 12.2-R: reject contradictory, failed, incomplete, watermark-mismatched, and legacy unlinked receipts."""
    import argparse
    import json
    from datetime import UTC, datetime

    from app.domain.timestamps import parse_rfc3339_utc

    pilot = _load_pilot_module()
    day = "2026-12-28"

    def _run_case(
        name: str,
        *,
        batch_session_id: str | None = "review-A",
        batch_hw: int | None = 2,
        receipt_overrides: dict[str, Any] | None = None,
        drop_receipt_fields: tuple[str, ...] = (),
    ) -> tuple[int, dict[str, Any]]:
        app, client, hdrs = _make_app(tmp_path / name)
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs).json()
        inst = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "device-test-a", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
        ).json()
        ih = {"Authorization": f"Bearer {inst['token']}"}

        batch: dict[str, Any] = {
            "protocolVersion": 1,
            "batchId": f"b-{name}",
            "installationId": "device-test-a",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "queueRemaining": 0,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{name}-1",
                    "installationId": "device-test-a",
                    "sequence": 1,
                    "occurredAt": f"{day}T00:07:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": f"run-{name}"},
                    "trace": {"traceId": f"trc-{name}"},
                    "outcome": {"status": "started"},
                },
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{name}-2",
                    "installationId": "device-test-a",
                    "sequence": 2,
                    "occurredAt": f"{day}T00:08:00Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": f"run-{name}"},
                    "trace": {"traceId": f"trc-{name}"},
                    "outcome": {"status": "success", "durationMs": 60000},
                },
            ],
        }
        if batch_session_id is not None:
            batch["syncSessionId"] = batch_session_id
        if batch_hw is not None:
            batch["cohortHighWaterSeq"] = batch_hw
        rb = client.post("/api/v1/telemetry/events/batch", json=batch, headers=ih)
        assert rb.status_code == 200, rb.text

        receipt: dict[str, Any] = {
            "syncSessionId": "review-A",
            "installationId": "device-test-a",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": day,
            "cohortHighWaterSeq": 2,
            "cohortTargetCount": 2,
            "cohortAckedCount": 2,
            "cohortPendingCount": 0,
            "inFlightCount": 0,
            "pendingCount": 0,
            "claimedCount": 2,
            "acceptedCount": 2,
            "locallyAcknowledgedCount": 2,
            "queueSnapshotStage": "after_ack_commit",
            "queueSnapshotAt": f"{day}T04:12:04Z",
            "queueState": "drained",
            "result": "synced",
        }
        if receipt_overrides:
            receipt.update(receipt_overrides)
        for field in drop_receipt_fields:
            receipt.pop(field, None)

        rs = client.post("/api/v1/telemetry/sync-sessions", json=receipt, headers=ih)
        assert rs.status_code == 200, rs.text

        recv_iso = f"{day}T04:12:00Z"
        rcpt_iso = f"{day}T04:12:05Z"
        _, _, recv_us = parse_rfc3339_utc(recv_iso)
        _, _, rcpt_us = parse_rfc3339_utc(rcpt_iso)
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                app.state.db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ?"),
                (recv_iso, recv_us),
            )
            cur.execute(
                app.state.db.adapt_sql("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?"),
                (rcpt_iso, rcpt_us),
            )
            cur.execute(
                app.state.db.adapt_sql("UPDATE installations SET last_received_at = ?, last_sync_at = ?"),
                (recv_iso, recv_iso),
            )

        monkeypatch.setattr(
            pilot,
            "_fetch_json",
            lambda url, token="", timeout=10: client.get(url.replace("https://local.test", ""), headers=hdrs).json(),
        )
        monkeypatch.setattr(pilot, "_git_sha", lambda: "5f59064c")
        out = tmp_path / f"obs-{name}.json"
        rc = 0
        for phase, clock in (("pre", "11:55"), ("window", "12:15"), ("window", "13:10"), ("post", "14:05")):
            dt = datetime.fromisoformat(f"{day}T{clock}:00+08:00").astimezone(UTC)
            monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
            rc = pilot.cmd_observe_window(
                argparse.Namespace(
                    profile="pilot",
                    date=day,
                    phase=phase,
                    out=str(out),
                    token="dummy",
                    server_url="https://local.test",
                    require_field_ok=(phase == "post"),
                )
            )
        return rc, json.loads(out.read_text(encoding="utf-8"))

    # 1. Valid baseline: acked=2/2, synced, drained -> exit 0
    rc_ok, st_ok = _run_case("ok")
    assert rc_ok == 0 and st_ok["status"] == "FIELD_OBSERVED_OK"

    # 2. Incomplete ack accounting: acked=1/2, synced -> exit 1
    rc_inc, st_inc = _run_case("incomplete", receipt_overrides={"cohortAckedCount": 1, "locallyAcknowledgedCount": 1})
    assert rc_inc == 1 and st_inc["status"] != "FIELD_OBSERVED_OK"
    assert st_inc["deviceCoverage"]["byDevice"]["device-test-a"] == "receipt_evidence_invalid"

    # 3. Contradictory failed result: acked=2/2, result=failed -> exit 1
    rc_fail, st_fail = _run_case("failed", receipt_overrides={"result": "failed"})
    assert rc_fail == 1 and st_fail["status"] != "FIELD_OBSERVED_OK"
    assert st_fail["deviceCoverage"]["byDevice"]["device-test-a"] == "sync_failed"

    # 4. Omitted required count fields -> exit 1
    rc_omit, st_omit = _run_case(
        "omit-counts",
        drop_receipt_fields=("cohortTargetCount", "cohortAckedCount", "cohortPendingCount", "pendingCount", "inFlightCount"),
    )
    assert rc_omit == 1 and st_omit["status"] != "FIELD_OBSERVED_OK"
    assert st_omit["deviceCoverage"]["byDevice"]["device-test-a"] == "receipt_evidence_invalid"

    # 5. Cohort watermark mismatch (batch=2 vs receipt=99) -> exit 1
    rc_hw, st_hw = _run_case("hw-mismatch", batch_hw=2, receipt_overrides={"cohortHighWaterSeq": 99})
    assert rc_hw == 1 and st_hw["status"] != "FIELD_OBSERVED_OK"
    assert st_hw["deviceCoverage"]["byDevice"]["device-test-a"] == "receipt_evidence_invalid"

    # 6. Legacy batch missing syncSessionId + receipt with another session -> exit 1
    rc_leg, st_leg = _run_case("legacy-no-sid", batch_session_id=None, receipt_overrides={"syncSessionId": "other-session"})
    assert rc_leg == 1 and st_leg["status"] != "FIELD_OBSERVED_OK"
    assert st_leg["deviceCoverage"]["byDevice"]["device-test-a"] == "receipt_evidence_invalid"


def test_custom_window_1300_1500_observer_no_false_gap(tmp_path: Path, monkeypatch: Any) -> None:
    """P1-03: custom 13:00-15:00 Asia/Shanghai window must NOT compute gaps against default 12:00-14:00."""
    import argparse
    import json
    from datetime import UTC, datetime

    from app.domain.timestamps import parse_rfc3339_utc

    pilot = _load_pilot_module()
    app, client, hdrs = _make_app(tmp_path / "custom-win")
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-c1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    r_b = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-cw-1",
            "installationId": "inst-c1",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "syncSessionId": "sess-cw-1",
            "queueRemaining": 0,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-cw-1",
                    "installationId": "inst-c1",
                    "sequence": 1,
                    "occurredAt": "2026-12-28T05:05:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": "run-cw-1"},
                    "trace": {"traceId": "trc-cw-1"},
                    "outcome": {"status": "started"},
                },
                {
                    "schemaVersion": 1,
                    "eventId": "ev-cw-2",
                    "installationId": "inst-c1",
                    "sequence": 2,
                    "occurredAt": "2026-12-28T05:05:05Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.2.0"},
                    "workflow": {"workflowId": "hague", "runId": "run-cw-1"},
                    "trace": {"traceId": "trc-cw-1"},
                    "outcome": {"status": "success", "durationMs": 5000},
                },
            ],
        },
        headers=inst_hdrs,
    )
    assert r_b.status_code == 200
    recv_iso = "2026-12-28T05:12:00Z"  # 13:12 Shanghai
    _, _, recv_us = parse_rfc3339_utc(recv_iso)
    rcpt_iso = "2026-12-28T05:12:05Z"
    _, _, rcpt_us = parse_rfc3339_utc(rcpt_iso)
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ?"), (recv_iso, recv_us)
        )
        cur.execute(
            app.state.db.adapt_sql("UPDATE installations SET last_received_at = ?, last_sync_at = ?"), (recv_iso, recv_iso)
        )
    client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-cw-1",
            "installationId": "inst-c1",
            "policyId": "pol-cw",
            "policyRevision": 0,
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": "2026-12-28",
            "windowStart": "13:00",
            "windowEnd": "15:00",
            "windowTimezone": "Asia/Shanghai",
            "cohortHighWaterSeq": 2,
            "cohortTargetCount": 2,
            "cohortAckedCount": 2,
            "cohortPendingCount": 0,
            "cohortQuarantinedCount": 0,
            "claimedCount": 2,
            "acceptedCount": 2,
            "duplicateCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "quarantinedCount": 0,
            "locallyAcknowledgedCount": 2,
            "queueSnapshotStage": "after_ack_commit",
            "queueSnapshotAt": rcpt_iso,
            "queueState": "drained",
            "result": "synced",
        },
        headers=inst_hdrs,
    )
    with app.state.db.transaction() as conn:
        conn.cursor().execute(
            app.state.db.adapt_sql("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?"),
            (rcpt_iso, rcpt_us),
        )

    def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
        path = url.replace("https://telemetry.test", "")
        return client.get(path, headers=hdrs).json()

    monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
    monkeypatch.setattr(pilot, "_git_sha", lambda: "sha-cw")
    out = tmp_path / "obs-cw.json"
    rc = 0
    for phase, ts_iso in (
        ("pre", "2026-12-28T04:55:00Z"),  # 12:55 Shanghai
        ("window", "2026-12-28T05:15:00Z"),  # 13:15 Shanghai (gap 15m)
        ("window", "2026-12-28T06:10:00Z"),  # 14:10 Shanghai (gap 55m)
        ("post", "2026-12-28T07:05:00Z"),  # 15:05 Shanghai (gap 50m)
    ):
        dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00")).astimezone(UTC)
        monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
        args = argparse.Namespace(
            profile="pilot",
            pilot_id="p122-cw",
            target_alias="gw",
            date="2026-12-28",
            phase=phase,
            server_url="https://telemetry.test",
            token="tok",
            window_start="13:00",
            window_end="15:00",
            timezone="Asia/Shanghai",
            duration_sec=0,
            interval_sec=60,
            expected_device=["inst-c1"],
            exclude_device=[],
            exclude_reason="",
            min_window_samples=2,
            min_window_span_sec=1800,
            max_window_gap_sec=3600,
            require_field_ok=(phase == "post"),
            out=str(out),
        )
        rc = pilot.cmd_observe_window(args)
    state = json.loads(out.read_text(encoding="utf-8"))
    assert rc == 0, state
    assert state["status"] == "FIELD_OBSERVED_OK"
    assert state["anomalies"] == []
