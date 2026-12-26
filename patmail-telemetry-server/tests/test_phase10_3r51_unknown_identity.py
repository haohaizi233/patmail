"""Phase 10.3-R5.1 B01: legacy_unknown identity isolation & projection eligibility."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_client(tmp_path: Path, db_name: str = "b01.db") -> tuple[TestClient, dict[str, str], dict[str, str]]:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / db_name}",
        environment="test",
        admin_api_key="b01-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-b01",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "b01-admin-key",
        "X-Org-Id": "org-b01",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-b01",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-b01-01",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}
    return client, admin_headers, inst_headers


def _item_ev(event_id: str, seq: int, wf_id: str, metric_id: str, unit: str, op_id: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-b01-01",
        "sequence": seq,
        "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "eventType": "business.item.verified",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, "runId": f"run-{event_id}"},
        "trace": {"traceId": f"tr-{event_id}"},
        "outcome": {"status": "success", "certainty": "confirmed"},
        "metrics": {"itemCount": 1},
        "attributes": {
            "metricId": metric_id,
            "businessUnit": unit,
            "measurementVersion": 1,
            "operationId": op_id,
            "businessItemId": op_id,
        },
    }


def test_b01_repro_legacy_unknown_annuity_must_not_count_verified(tmp_path: Path) -> None:
    client, admin_headers, inst_headers = _make_client(tmp_path, "b01-annuity.db")
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "batch-b01-1",
            "installationId": "inst-b01-01",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _item_ev("ev-b01-ann-1", 1, "patent-annuity-verification", "annuity_verified", "checked_record", "op_ann_1")
            ],
        },
        headers=inst_headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "ev-b01-ann-1" in body["quarantinedEventIds"]
    ov = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    ann = [u for u in (ov.get("volumeByUnit") or []) if u.get("workflowId") == "patent-annuity-verification"]
    assert sum(int(u.get("verified") or 0) for u in ann) == 0


def test_b01_repro_legacy_unknown_new_workflow_must_not_be_permanently_rejected(tmp_path: Path) -> None:
    client, _admin_headers, inst_headers = _make_client(tmp_path, "b01-unknown-wf.db")
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "batch-b01-2",
            "installationId": "inst-b01-01",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [_item_ev("ev-b01-new-1", 1, "future-unknown-workflow", "future_metric", "future_unit", "op_fut_1")],
        },
        headers=inst_headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["rejectedEvents"] == []
    assert "ev-b01-new-1" in body["quarantinedEventIds"]
