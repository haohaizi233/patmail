"""Phase 12.3 W1 server verification suite: A01-A11, A16-A18, A20-A21."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.receipt_verifier import REASON_LABELS_ZH, verify_window_sync_closure
from app.domain.timestamps import parse_rfc3339_utc
from app.main import create_app


def _make_app(tmp_path: Path, org_id: str = "org-p123") -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=f"sqlite:///{tmp_path / f'{org_id}.db'}",
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id=org_id,
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": "system_admin"}
    return app, client, hdrs


def _enroll_device(client: TestClient, hdrs: dict[str, str], inst_id: str, dept: str = "dept-ip") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.3.0"},
    ).json()
    return {"Authorization": f"Bearer {inst['token']}"}


def _make_events(inst_id: str, prefix: str, count: int, occurred_at: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for i in range(1, count + 1):
        items.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-{prefix}-{i}",
                "installationId": inst_id,
                "sequence": i,
                "occurredAt": occurred_at,
                "eventType": "workflow.started" if i == 1 else "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.3.0"},
                "workflow": {"workflowId": "hague", "runId": f"run-{prefix}"},
                "trace": {"traceId": f"trc-{prefix}"},
                "outcome": {"status": "started" if i == 1 else "success", "durationMs": 5000},
            }
        )
    return items


def _latest_completed_window_utc() -> tuple[str, str, int]:
    tz = ZoneInfo("Asia/Shanghai")
    now_local = datetime.now(UTC).astimezone(tz)
    today = now_local.date()
    win_end = datetime(today.year, today.month, today.day, 14, 0, tzinfo=tz)
    d = today if now_local >= win_end else (today - timedelta(days=1))
    dt_utc = datetime(d.year, d.month, d.day, 12, 12, tzinfo=tz).astimezone(UTC)
    iso = dt_utc.isoformat().replace("+00:00", "Z")
    _, _, ts_us = parse_rfc3339_utc(iso)
    return d.isoformat(), iso, ts_us


def test_a04_a08_a09_a10_verifier_invariants() -> None:
    """Pure verifier invariants: upper bound, trigger contradiction, ACK-lost duplicate replay, temporal order."""
    # A04: single batch accepted=2, dup=0 claiming 99/99 -> rejected
    v_a04 = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b1",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 2,
                "duplicate_count": 0,
                "cohort_high_water_seq": 2,
                "received_at_us": 1000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s1",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_high_water_seq": 2,
                "cohort_target_count": 99,
                "cohort_acked_count": 99,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
    )
    assert v_a04["scheduledBusinessUploadVerified"] is False
    assert v_a04["receiptVerificationReason"] == "cohort_target_exceeds_server_batches"
    assert v_a04["receiptVerificationLabelZh"] == REASON_LABELS_ZH["cohort_target_exceeds_server_batches"]

    # A08: trigger='manual' with rootTrigger='scheduled' -> rejected
    v_a08 = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b1",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 2,
                "duplicate_count": 0,
                "received_at_us": 1000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s1",
                "trigger": "manual",
                "root_trigger": "scheduled",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
    )
    assert v_a08["scheduledBusinessUploadVerified"] is False
    assert v_a08["receiptVerificationReason"] == "receipt_trigger_root_contradiction"

    # A09: ACK-lost replay returning 2 duplicate events -> ALLOWED (provable bound = 0 + 2 = 2)
    v_a09 = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-replay",
                "sync_session_id": "s-retry",
                "sync_trigger": "retry",
                "root_trigger": "scheduled",
                "accepted_count": 0,
                "duplicate_count": 2,
                "cohort_high_water_seq": 2,
                "received_at_us": 5000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s-retry",
                "trigger": "retry",
                "root_trigger": "scheduled",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_high_water_seq": 2,
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 5000,  # equal timestamp permitted
            }
        ],
    )
    assert v_a09["scheduledBusinessUploadVerified"] is True
    assert v_a09["receiptVerificationReason"] == "verified"

    # A10: receipt received strictly BEFORE latest batch in same session -> rejected
    v_a10 = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b2",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 2,
                "duplicate_count": 0,
                "received_at_us": 9000,
            },
            {
                "batch_id": "b1",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 1,
                "duplicate_count": 0,
                "received_at_us": 1000,
            },
        ],
        sessions=[
            {
                "sync_session_id": "s1",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 3,
                "cohort_acked_count": 3,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
    )
    assert v_a10["scheduledBusinessUploadVerified"] is False
    assert v_a10["receiptVerificationReason"] == "receipt_precedes_latest_batch"

    # A07: window date & timezone mismatch rejected
    v_a07_date = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b1",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 1,
                "duplicate_count": 0,
                "received_at_us": 1000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s1",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "result": "synced",
                "window_date": "2026-12-20",
                "window_timezone": "Asia/Shanghai",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 1,
                "cohort_acked_count": 1,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
        expected_window_date="2026-12-28",
    )
    assert v_a07_date["receiptVerificationReason"] == "window_date_mismatch"


def test_a11_receipt_idempotency_conflict_409_and_preservation(tmp_path: Path) -> None:
    """A11: identical receipt replay is duplicate=True, conflict=False; conflicting receipt returns HTTP 409 and preserves first fact."""
    app, client, hdrs = _make_app(tmp_path)
    ih = _enroll_device(client, hdrs, "inst-a11")
    win_date, win_iso, _win_us = _latest_completed_window_utc()

    base_receipt = {
        "syncSessionId": "sess-conflict-1",
        "installationId": "inst-a11",
        "trigger": "scheduled",
        "rootTrigger": "scheduled",
        "windowDate": win_date,
        "windowStart": "12:00",
        "windowEnd": "14:00",
        "windowTimezone": "Asia/Shanghai",
        "cohortHighWaterSeq": 2,
        "cohortTargetCount": 2,
        "cohortAckedCount": 2,
        "cohortPendingCount": 0,
        "pendingCount": 0,
        "inFlightCount": 0,
        "queueSnapshotStage": "after_ack_commit",
        "queueSnapshotAt": win_iso,
        "queueState": "drained",
        "result": "synced",
    }
    r1 = client.post("/api/v1/telemetry/sync-sessions", json=base_receipt, headers=ih)
    assert r1.status_code == 200 and r1.json()["duplicate"] is False and r1.json()["conflict"] is False

    r2 = client.post("/api/v1/telemetry/sync-sessions", json=base_receipt, headers=ih)
    assert r2.status_code == 200 and r2.json()["duplicate"] is True and r2.json()["conflict"] is False

    conflicting = {**base_receipt, "result": "failed", "cohortAckedCount": 1}
    r3 = client.post("/api/v1/telemetry/sync-sessions", json=conflicting, headers=ih)
    assert r3.status_code == 409
    assert r3.json()["detail"]["errorCode"] == "RECEIPT_CONTENT_CONFLICT"

    # First row MUST be preserved intact and conflict_count incremented to 1
    with app.state.db.transaction() as conn:
        row = dict(
            conn.cursor()
            .execute(
                "SELECT result, cohort_acked_count, conflict_count FROM telemetry_sync_sessions "
                "WHERE sync_session_id = 'sess-conflict-1'"
            )
            .fetchone()
        )
    assert row["result"] == "synced"
    assert int(row["cohort_acked_count"]) == 2
    assert int(row["conflict_count"]) == 1


def test_a20_a21_a17_five_device_roster_unified_across_apis(tmp_path: Path) -> None:
    """A20/A21/A17: 5-device 2+1+2 roster agrees across window-coverage, ops/alerts/evaluate, and RBAC masking."""
    app, client, hdrs = _make_app(tmp_path)
    win_date, win_iso, win_us = _latest_completed_window_utc()
    rcpt_iso = (datetime.fromisoformat(win_iso.replace("Z", "+00:00")) + timedelta(seconds=5)).isoformat().replace("+00:00", "Z")
    _, _, rcpt_us = parse_rfc3339_utc(rcpt_iso)

    tokens = {f"dev-{i}": _enroll_device(client, hdrs, f"dev-{i}", dept="dept-ip" if i <= 3 else "dept-ops") for i in range(1, 6)}
    with app.state.db.transaction() as conn:
        conn.cursor().execute("UPDATE installations SET created_at = '2026-12-01T00:00:00Z'")

    # dev-1, dev-2: valid scheduled business upload (B = 2)
    for d_id in ("dev-1", "dev-2"):
        sid = f"sess-{d_id}"
        rb = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"b-{d_id}",
                "installationId": d_id,
                "firstSequence": 1,
                "lastSequence": 2,
                "syncTrigger": "scheduled",
                "rootTrigger": "scheduled",
                "syncSessionId": sid,
                "cohortHighWaterSeq": 2,
                "queueRemaining": 0,
                "events": _make_events(d_id, d_id, 2, win_iso),
            },
            headers=tokens[d_id],
        )
        assert rb.status_code == 200
        rs = client.post(
            "/api/v1/telemetry/sync-sessions",
            json={
                "syncSessionId": sid,
                "installationId": d_id,
                "trigger": "scheduled",
                "rootTrigger": "scheduled",
                "windowDate": win_date,
                "windowStart": "12:00",
                "windowEnd": "14:00",
                "windowTimezone": "Asia/Shanghai",
                "cohortHighWaterSeq": 2,
                "cohortTargetCount": 2,
                "cohortAckedCount": 2,
                "cohortPendingCount": 0,
                "pendingCount": 0,
                "inFlightCount": 0,
                "queueSnapshotStage": "after_ack_commit",
                "queueState": "drained",
                "result": "synced",
            },
            headers=tokens[d_id],
        )
        assert rs.status_code == 200

    # dev-3: valid scheduled empty check (E = 1)
    rs_empty = client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-dev-3",
            "installationId": "dev-3",
            "trigger": "scheduled",
            "rootTrigger": "scheduled",
            "windowDate": win_date,
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "windowTimezone": "Asia/Shanghai",
            "cohortTargetCount": 0,
            "cohortAckedCount": 0,
            "cohortPendingCount": 0,
            "pendingCount": 0,
            "inFlightCount": 0,
            "queueSnapshotStage": "after_ack_commit",
            "queueState": "drained",
            "result": "empty",
        },
        headers=tokens["dev-3"],
    )
    assert rs_empty.status_code == 200

    # dev-4: batch uploaded WITHOUT post-ACK receipt (U)
    rb4 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-dev-4",
            "installationId": "dev-4",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "syncSessionId": "sess-dev-4",
            "cohortHighWaterSeq": 2,
            "queueRemaining": 0,
            "events": _make_events("dev-4", "dev-4", 2, win_iso),
        },
        headers=tokens["dev-4"],
    )
    assert rb4.status_code == 200

    # dev-5: never contacted (U)
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("UPDATE telemetry_batches SET received_at = ?, received_at_us = ?", (win_iso, win_us))
        cur.execute("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?", (rcpt_iso, rcpt_us))

    # 1. Read-only analytics/window-coverage matches exact 2 + 1 + 2 = 5
    cov = client.get("/api/v1/analytics/window-coverage", params={"date": win_date}, headers=hdrs)
    assert cov.status_code == 200
    body = cov.json()
    assert body["rosterCount"] == 5
    assert body["businessUploadVerifiedCount"] == 2
    assert body["emptyCheckVerifiedCount"] == 1
    assert body["unverifiedCount"] == 2
    assert body["checkExecutedCount"] == 3
    assert body["checkCoverageRate"] == 0.6
    assert body["businessUploadShare"] == 0.4
    assert body["unverifiedByReason"] == {"post_ack_receipt_missing": 1, "no_batches": 1}

    # 2. Alert evaluation agrees to the exact digit
    alerts_diag = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert alerts_diag["fixedRosterCount"] == 5
    assert alerts_diag["verifiedScheduledBusinessUploadCount"] == 2
    assert alerts_diag["verifiedScheduledEmptyCheckCount"] == 1
    assert alerts_diag["scheduledCheckExecutedCount"] == 3

    # 3. Department-scoped executive masks technical IDs/fields and restricts to dept-ip (dev-1, dev-2, dev-3)
    dept_hdrs = {
        "X-Admin-Key": "test-key",
        "X-Org-Id": "org-p123",
        "X-Role": "department_manager",
        "X-Department-Id": "dept-ip",
    }
    cov_dept = client.get(
        "/api/v1/analytics/window-coverage",
        params={"date": win_date},
        headers=dept_hdrs,
    ).json()
    assert cov_dept["rosterCount"] == 3
    assert cov_dept["businessUploadVerifiedCount"] == 2
    assert cov_dept["emptyCheckVerifiedCount"] == 1
    assert cov_dept["unverifiedCount"] == 0
    assert all("matchedSessionId" not in d for d in cov_dept["devices"])

    # 4. Empty roster (N=0) returns null rates (never 100%)
    cov_empty = client.get(
        "/api/v1/analytics/window-coverage",
        params={"date": win_date, "departmentId": "dept-empty"},
        headers=hdrs,
    ).json()
    assert cov_empty["rosterCount"] == 0
    assert cov_empty["checkCoverageRate"] is None
    assert cov_empty["businessUploadShare"] is None


def test_a17_telemetry_config_resolves_authenticated_org_policy(tmp_path: Path) -> None:
    """A17: /api/v1/telemetry/config resolves caller org's effective window rather than leaking default org."""
    _app, client, hdrs_a = _make_app(tmp_path, org_id="org-default")
    hdrs_b = {"X-Admin-Key": "test-key", "X-Org-Id": "org-tenant-b", "X-Role": "system_admin"}

    # Publish a custom policy for org-tenant-b (13:00-15:00)
    draft = client.post(
        "/api/v1/policies/draft",
        json={
            "policyId": "pol-tenant-b",
            "sync": {"windowStart": "13:00", "windowEnd": "15:00", "timezone": "Asia/Shanghai"},
        },
        headers=hdrs_b,
    )
    assert draft.status_code == 200, draft.text
    rev = draft.json()["revision"]
    pub = client.post("/api/v1/policies/pol-tenant-b/publish", json={"revision": rev}, headers=hdrs_b)
    assert pub.status_code == 200, pub.text

    cfg_default = client.get("/api/v1/telemetry/config", headers=hdrs_a).json()
    cfg_b = client.get("/api/v1/telemetry/config", headers=hdrs_b).json()
    assert cfg_default["windowStart"] == "12:00"
    assert cfg_b["windowStart"] == "13:00"
    assert cfg_b["windowEnd"] == "15:00"
    assert cfg_b["supportsScheduledEmptyChecks"] is True
