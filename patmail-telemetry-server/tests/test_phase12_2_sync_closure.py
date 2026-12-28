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
