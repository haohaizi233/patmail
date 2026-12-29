"""Phase 12.4 W0 RED->GREEN tests: zero-accepted receipt false positive & retry-chain hardening."""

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


def _make_app(tmp_path: Path, org_id: str = "org-w0") -> tuple[Any, TestClient, dict[str, str]]:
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
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.4.0"},
    ).json()
    return {"Authorization": f"Bearer {inst['token']}"}


def _make_events(inst_id: str, prefix: str, count: int, occurred_at: str, *, schema_version: int = 1) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for i in range(1, count + 1):
        items.append(
            {
                "schemaVersion": schema_version,
                "eventId": f"ev-{prefix}-{i}",
                "installationId": inst_id,
                "sequence": i,
                "occurredAt": occurred_at,
                "eventType": "workflow.started" if i == 1 else "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.4.0"},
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


def test_t01_zero_accepted_batch_with_forged_receipt_is_rejected_across_all_views(tmp_path: Path) -> None:
    """T01: 5-device roster where dev-1 sends 2 unsupported schemaVersion events (0 accepted, 2 rejected) and forges synced 2/2."""
    app, client, hdrs = _make_app(tmp_path)
    win_date, win_iso, win_us = _latest_completed_window_utc()
    rcpt_iso = (datetime.fromisoformat(win_iso.replace("Z", "+00:00")) + timedelta(seconds=5)).isoformat().replace("+00:00", "Z")
    _, _, rcpt_us = parse_rfc3339_utc(rcpt_iso)

    tokens = {f"dev-{i}": _enroll_device(client, hdrs, f"dev-{i}", dept="dept-ip") for i in range(1, 6)}
    with app.state.db.transaction() as conn:
        conn.cursor().execute("UPDATE installations SET created_at = '2026-12-01T00:00:00Z'")

    # dev-1: 2 unsupported schemaVersion events -> accepted=0, duplicate=0, permanent rejected=2
    rb1 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-dev-1-bad",
            "installationId": "dev-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "syncSessionId": "sess-dev-1",
            "cohortHighWaterSeq": 2,
            "queueRemaining": 0,
            "events": _make_events("dev-1", "dev-1", 2, win_iso, schema_version=99),
        },
        headers=tokens["dev-1"],
    )
    assert rb1.status_code == 200
    rb1_body = rb1.json()
    assert rb1_body["acceptedEventIds"] == []
    assert rb1_body["duplicateEventIds"] == []
    assert len(rb1_body["rejectedEvents"]) == 2
    assert all(r["permanent"] is True for r in rb1_body["rejectedEvents"])

    # dev-1 forges a synced 2/2 receipt
    rs1 = client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-dev-1",
            "installationId": "dev-1",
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
        headers=tokens["dev-1"],
    )
    assert rs1.status_code == 200

    # dev-2: valid 2/2 scheduled business upload
    rb2 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-dev-2",
            "installationId": "dev-2",
            "firstSequence": 1,
            "lastSequence": 2,
            "syncTrigger": "scheduled",
            "rootTrigger": "scheduled",
            "syncSessionId": "sess-dev-2",
            "cohortHighWaterSeq": 2,
            "queueRemaining": 0,
            "events": _make_events("dev-2", "dev-2", 2, win_iso),
        },
        headers=tokens["dev-2"],
    )
    assert rb2.status_code == 200
    assert len(rb2.json()["acceptedEventIds"]) == 2
    rs2 = client.post(
        "/api/v1/telemetry/sync-sessions",
        json={
            "syncSessionId": "sess-dev-2",
            "installationId": "dev-2",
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
        headers=tokens["dev-2"],
    )
    assert rs2.status_code == 200

    # dev-3: valid scheduled empty check
    rs3 = client.post(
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
    assert rs3.status_code == 200

    # dev-4: batch uploaded without receipt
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

    # dev-5: never contacted
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("UPDATE telemetry_batches SET received_at = ?, received_at_us = ?", (win_iso, win_us))
        cur.execute("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ?", (rcpt_iso, rcpt_us))

    # 1. window-coverage API: roster=5, B=1, E=1, U=3, executed=2, coverage=0.4, businessShare=0.2
    cov = client.get("/api/v1/analytics/window-coverage", params={"date": win_date}, headers=hdrs)
    assert cov.status_code == 200
    body = cov.json()
    assert body["rosterCount"] == 5
    assert body["businessUploadVerifiedCount"] == 1
    assert body["emptyCheckVerifiedCount"] == 1
    assert body["unverifiedCount"] == 3
    assert body["checkExecutedCount"] == 2
    assert body["checkCoverageRate"] == 0.4
    assert body["businessUploadShare"] == 0.2
    assert body["unverifiedByReason"]["server_batch_zero_accepted"] == 1
    assert body["unverifiedByReason"]["post_ack_receipt_missing"] == 1
    assert body["unverifiedByReason"]["no_batches"] == 1

    # dev-1 diagnostic reason is preserved
    dev1 = next(d for d in body["devices"] if d["installationId"] == "dev-1")
    assert dev1["category"] == "unverified"
    assert dev1["reasonCode"] == "server_batch_zero_accepted"
    assert dev1["reasonLabelZh"] == REASON_LABELS_ZH["server_batch_zero_accepted"]

    # 2. reconciliation agrees for dev-1
    win_start_iso = (
        (datetime.fromisoformat(win_iso.replace("Z", "+00:00")) - timedelta(minutes=12)).isoformat().replace("+00:00", "Z")
    )
    win_end_iso = (
        (datetime.fromisoformat(win_start_iso.replace("Z", "+00:00")) + timedelta(hours=2)).isoformat().replace("+00:00", "Z")
    )
    rec = client.get(
        "/api/v1/reconciliation",
        params={
            "installationId": "dev-1",
            "windowFrom": win_start_iso,
            "windowTo": win_end_iso,
            "expectedWindowDate": win_date,
        },
        headers=hdrs,
    )
    assert rec.status_code == 200
    wse = rec.json()["windowSyncEvidence"]
    assert wse["scheduledBusinessUploadVerified"] is False
    assert wse["receiptVerificationReason"] == "server_batch_zero_accepted"

    # 3. ops alerts evaluate agrees
    alerts_diag = client.post("/api/v1/ops/alerts/evaluate", headers=hdrs).json()["diagnostics"]
    assert alerts_diag["fixedRosterCount"] == 5
    assert alerts_diag["verifiedScheduledBusinessUploadCount"] == 1
    assert alerts_diag["verifiedScheduledEmptyCheckCount"] == 1
    assert alerts_diag["scheduledCheckExecutedCount"] == 2


def test_w0_distinguishes_zero_missing_conflict_and_blocks_duplicate_inflation() -> None:
    """W0 pure verifier invariants: zero vs missing vs inflation vs retry chain validation."""
    # Case 1: provable_bound is None (batch missing count columns) -> server_batch_evidence_missing
    v_missing = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-missing",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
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
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
    )
    assert v_missing["scheduledBusinessUploadVerified"] is False
    assert v_missing["receiptVerificationReason"] == "server_batch_evidence_missing"

    # Case 2: provable_bound == 0 (all rejected) -> server_batch_zero_accepted
    v_zero = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-zero",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 0,
                "duplicate_count": 0,
                "rejected_count": 2,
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
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            }
        ],
    )
    assert v_zero["scheduledBusinessUploadVerified"] is False
    assert v_zero["receiptVerificationReason"] == "server_batch_zero_accepted"

    # Case 3: Duplicate-event inflation across retry batches with overlapping [first_sequence, last_sequence]
    v_inflate = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-retry",
                "organization_id": "org-1",
                "installation_id": "dev-1",
                "sync_session_id": "s-retry",
                "sync_trigger": "retry",
                "root_trigger": "scheduled",
                "first_sequence": 1,
                "last_sequence": 2,
                "accepted_count": 0,
                "duplicate_count": 2,
                "received_at_us": 3000,
            },
            {
                "batch_id": "b-parent",
                "organization_id": "org-1",
                "installation_id": "dev-1",
                "sync_session_id": "s-parent",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "first_sequence": 1,
                "last_sequence": 2,
                "accepted_count": 2,
                "duplicate_count": 0,
                "received_at_us": 1000,
            },
        ],
        sessions=[
            {
                "organization_id": "org-1",
                "installation_id": "dev-1",
                "sync_session_id": "s-retry",
                "trigger": "retry",
                "root_trigger": "scheduled",
                "parent_sync_session_id": "s-parent",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 4,
                "cohort_acked_count": 4,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 4000,
            }
        ],
    )
    assert v_inflate["scheduledBusinessUploadVerified"] is False
    assert v_inflate["receiptVerificationReason"] == "cohort_target_exceeds_server_batches"
    assert v_inflate["provableBatchEventBound"] == 2

    # Case 4: Non-retry session attempting to borrow from another session -> retry_chain_invalid
    v_borrow_non_retry = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b1",
                "sync_session_id": "s1",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 1,
                "duplicate_count": 0,
                "received_at_us": 2000,
            },
            {
                "batch_id": "b-other",
                "sync_session_id": "s-other",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 5,
                "duplicate_count": 0,
                "received_at_us": 1000,
            },
        ],
        sessions=[
            {
                "sync_session_id": "s1",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "parent_sync_session_id": "s-other",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 3000,
            }
        ],
    )
    assert v_borrow_non_retry["scheduledBusinessUploadVerified"] is False
    assert v_borrow_non_retry["receiptVerificationReason"] == "retry_chain_invalid"

    # Case 5: Retry borrowing a parent from a different installation -> retry_chain_invalid
    v_cross_inst = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b1",
                "organization_id": "org-1",
                "installation_id": "dev-1",
                "sync_session_id": "s-retry",
                "sync_trigger": "retry",
                "root_trigger": "scheduled",
                "accepted_count": 0,
                "duplicate_count": 0,
                "received_at_us": 2000,
            },
            {
                "batch_id": "b-other-dev",
                "organization_id": "org-1",
                "installation_id": "dev-2",
                "sync_session_id": "s-parent",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 2,
                "duplicate_count": 0,
                "received_at_us": 1000,
            },
        ],
        sessions=[
            {
                "organization_id": "org-1",
                "installation_id": "dev-1",
                "sync_session_id": "s-retry",
                "trigger": "retry",
                "root_trigger": "scheduled",
                "parent_sync_session_id": "s-parent",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 3000,
            }
        ],
    )
    assert v_cross_inst["scheduledBusinessUploadVerified"] is False
    assert v_cross_inst["receiptVerificationReason"] == "retry_chain_invalid"

    # Case 6: Source grouping — remote_command batch in same window does NOT invalidate scheduled empty check
    v_remote_plus_empty = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-remote",
                "sync_session_id": "s-remote",
                "sync_trigger": "remote_command",
                "root_trigger": "remote_command",
                "accepted_count": 5,
                "duplicate_count": 0,
                "received_at_us": 1000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s-remote",
                "trigger": "remote_command",
                "root_trigger": "remote_command",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 5,
                "cohort_acked_count": 5,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 1500,
            },
            {
                "sync_session_id": "s-sched-empty",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "result": "empty",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 0,
                "cohort_acked_count": 0,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 2000,
            },
        ],
    )
    assert v_remote_plus_empty["scheduledEmptyVerified"] is True
    assert v_remote_plus_empty["scheduledBusinessUploadVerified"] is False
    assert v_remote_plus_empty["receiptVerificationReason"] == "scheduled_empty_check"

    # Case 7: Remote command only (no scheduled session or batch) -> remote_command_only (NOT scheduled verified)
    v_remote_only = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-remote",
                "sync_session_id": "s-remote",
                "sync_trigger": "remote_command",
                "root_trigger": "remote_command",
                "accepted_count": 2,
                "duplicate_count": 0,
                "received_at_us": 1000,
            }
        ],
        sessions=[
            {
                "sync_session_id": "s-remote",
                "trigger": "remote_command",
                "root_trigger": "remote_command",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 1500,
            }
        ],
    )
    assert v_remote_only["scheduledBusinessUploadVerified"] is False
    assert v_remote_only["scheduledEmptyVerified"] is False
    assert v_remote_only["receiptVerificationReason"] == "remote_command_only"


def test_t16_scheduled_failure_not_washed_green_by_later_remote_backfill() -> None:
    """T16: A failed scheduled lunch upload stays failed even after a later remote_command backfill succeeds."""
    v = verify_window_sync_closure(
        batches=[
            {
                "batch_id": "b-sched-bad",
                "sync_session_id": "s-sched-fail",
                "sync_trigger": "scheduled",
                "root_trigger": "scheduled",
                "accepted_count": 0,
                "duplicate_count": 0,
                "rejected_count": 2,
                "received_at_us": 1000,
            },
            {
                "batch_id": "b-remote-ok",
                "sync_session_id": "s-remote-ok",
                "sync_trigger": "remote_command",
                "root_trigger": "remote_command",
                "accepted_count": 2,
                "duplicate_count": 0,
                "rejected_count": 0,
                "received_at_us": 5000,
            },
        ],
        sessions=[
            {
                "sync_session_id": "s-sched-fail",
                "trigger": "scheduled",
                "root_trigger": "scheduled",
                "result": "failed",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "backlog_remaining",
                "cohort_target_count": 2,
                "cohort_acked_count": 0,
                "cohort_pending_count": 2,
                "pending_count": 2,
                "in_flight_count": 0,
                "received_at_us": 1200,
            },
            {
                "sync_session_id": "s-remote-ok",
                "trigger": "remote_command",
                "root_trigger": "remote_command",
                "result": "synced",
                "queue_snapshot_stage": "after_ack_commit",
                "queue_state": "drained",
                "cohort_target_count": 2,
                "cohort_acked_count": 2,
                "cohort_pending_count": 0,
                "pending_count": 0,
                "in_flight_count": 0,
                "received_at_us": 5200,
            },
        ],
    )
    assert v["scheduledBusinessUploadVerified"] is False
    assert v["scheduledEmptyVerified"] is False
    assert v["scheduledCheckVerified"] is False
