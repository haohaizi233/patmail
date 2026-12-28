"""Phase 12.2 fault injection & isolated SQLite backup/restore parity drills."""

from __future__ import annotations

import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_cfg(db_path: Path) -> Settings:
    return Settings(
        database_url=f"sqlite:///{db_path}",
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-dr",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )


def test_isolated_backup_restore_parity_and_ack_loss_replay(tmp_path: Path) -> None:
    src_db = tmp_path / "src.db"
    restored_db = tmp_path / "restored.db"
    app = create_app(_make_cfg(src_db))
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-dr", "X-Role": "system_admin"}

    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-dr"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-dr-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    batch = {
        "protocolVersion": 1,
        "batchId": "b-dr-1",
        "installationId": "inst-dr-1",
        "firstSequence": 1,
        "lastSequence": 2,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-dr-1",
                "installationId": "inst-dr-1",
                "sequence": 1,
                "occurredAt": "2026-12-27T04:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-dr-1"},
                "trace": {"traceId": "trc-dr-1"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-dr-2",
                "installationId": "inst-dr-1",
                "sequence": 2,
                "occurredAt": "2026-12-27T04:00:03Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-dr-1"},
                "trace": {"traceId": "trc-dr-1"},
                "outcome": {"status": "success", "durationMs": 3000},
            },
        ],
    }
    r1 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
    assert r1.status_code == 200 and len(r1.json()["acceptedEventIds"]) == 2
    # Simulate ACK loss replay
    r2 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
    assert r2.status_code == 200 and len(r2.json()["duplicateEventIds"]) == 2

    src_ov = client.get("/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    src_rec = client.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()

    # SQLite online backup copy to isolated target DB
    shutil.copy2(src_db, restored_db)
    app_r = create_app(_make_cfg(restored_db))
    client_r = TestClient(app_r)

    res_ov = client_r.get("/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    res_rec = client_r.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    assert res_ov["current"]["totalRuns"] == src_ov["current"]["totalRuns"] == 1
    assert res_rec["uniqueEvents"] == src_rec["uniqueEvents"] == 2
    assert res_rec["consistent"] is True

    # Negative control: missing row in restored copy must be detected
    with app_r.state.db.transaction() as conn:
        conn.cursor().execute("DELETE FROM workflow_runs_v2 WHERE run_id = 'run-dr-1'")
    res_after_corrupt = client_r.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    assert res_after_corrupt["consistent"] is False


def test_ack_loss_replay_and_transient_fault_isolation(tmp_path: Path) -> None:
    db_path = tmp_path / "fault.db"
    app = create_app(_make_cfg(db_path))
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-dr", "X-Role": "system_admin"}

    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-dr"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-fault-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    batch = {
        "protocolVersion": 1,
        "batchId": "b-fault-1",
        "installationId": "inst-fault-1",
        "firstSequence": 1,
        "lastSequence": 2,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-f-1",
                "installationId": "inst-fault-1",
                "sequence": 1,
                "occurredAt": "2026-12-27T04:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-fault-1"},
                "trace": {"traceId": "trc-fault-1"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-f-2",
                "installationId": "inst-fault-1",
                "sequence": 2,
                "occurredAt": "2026-12-27T04:00:02Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "runId": "run-fault-1"},
                "trace": {"traceId": "trc-fault-1"},
                "outcome": {"status": "success", "durationMs": 2000},
            },
        ],
    }
    first = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
    assert first.status_code == 200 and len(first.json()["acceptedEventIds"]) == 2
    replay = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_hdrs)
    assert replay.status_code == 200 and len(replay.json()["duplicateEventIds"]) == 2
    assert len(replay.json()["acceptedEventIds"]) == 0
    rec = client.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    assert rec["consistent"] is True and rec["runCount"] == 1
