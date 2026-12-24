"""End-to-end backend tests covering ingestion, idempotency, security, RBAC, and analytics."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_client(tmp_path: Path) -> TestClient:
    db_path = tmp_path / "test_telemetry.db"
    settings = Settings(
        database_url=f"sqlite:///{db_path}",
        admin_api_key="test-admin-key",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=8 * 1024 * 1024,
        default_org_id="org-a",
        environment="test",
    )
    return TestClient(create_app(settings))


def _sample_event(event_id: str, seq: int, **overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-1",
        "sequence": seq,
        "occurredAt": "2026-12-24T04:15:00Z",
        "eventType": "workflow.started",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0", "compatibilityTarget": "chrome108"},
        "actor": {"pseudonymousUserId": "u-hash-1", "departmentId": "dept-int", "roleId": "international-process"},
        "workflow": {"workflowId": "publicationIntake", "categoryId": "official-sync", "runId": "run-1"},
        "trace": {"traceId": "trc-1", "spanId": "spn-1"},
        "outcome": {"status": "started", "certainty": "not_applicable"},
    }
    base.update(overrides)
    return base


def test_health_and_enroll_and_idempotent_batch(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    assert client.get("/healthz").status_code == 200
    assert client.get("/readyz").status_code == 200

    enroll = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-1", "organizationId": "org-a", "departmentId": "dept-int", "extensionVersion": "2.0.0"},
    )
    assert enroll.status_code == 200
    token = enroll.json()["token"]
    headers = {"Authorization": f"Bearer {token}"}

    batch_payload = {
        "protocolVersion": 1,
        "batchId": "batch-1",
        "installationId": "inst-1",
        "firstSequence": 1,
        "lastSequence": 3,
        "events": [
            _sample_event("ev-1", 1),
            _sample_event("ev-2", 2, eventType="business.item.verified", metrics={"itemCount": 5}),
            _sample_event(
                "ev-3",
                3,
                eventType="workflow.completed",
                outcome={"status": "success", "durationMs": 1200, "certainty": "confirmed"},
            ),
        ],
    }

    r1 = client.post("/api/v1/telemetry/events/batch", json=batch_payload, headers=headers)
    assert r1.status_code == 200
    assert r1.json()["acceptedEventIds"] == ["ev-1", "ev-2", "ev-3"]
    assert r1.json()["duplicateEventIds"] == []

    # Retry identical batch (lost receipt simulation) -> all deduplicated!
    r2 = client.post("/api/v1/telemetry/events/batch", json=batch_payload, headers=headers)
    assert r2.status_code == 200
    assert r2.json()["acceptedEventIds"] == []
    assert r2.json()["duplicateEventIds"] == ["ev-1", "ev-2", "ev-3"]

    # Gzip-compressed batch support
    gzip_body = gzip.compress(
        json.dumps(
            {
                "protocolVersion": 1,
                "batchId": "batch-gz",
                "installationId": "inst-1",
                "firstSequence": 4,
                "lastSequence": 4,
                "events": [
                    _sample_event(
                        "ev-4",
                        4,
                        eventType="business.item.failed",
                        severity="error",
                        outcome={"status": "failed", "errorCategory": "TIMEOUT", "errorCode": "TIMEOUT"},
                    )
                ],
            }
        ).encode("utf-8")
    )
    r3 = client.post(
        "/api/v1/telemetry/events/batch",
        content=gzip_body,
        headers={**headers, "Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert r3.status_code == 200
    assert r3.json()["acceptedEventIds"] == ["ev-4"]

    # Metrics must count verified=5, failed=1, runs=1 (no double-count after retry)
    admin_headers = {"x-admin-key": "test-admin-key", "x-org-id": "org-a", "x-role": "enterprise_manager"}
    overview = client.get("/api/v1/metrics/overview", headers=admin_headers)
    assert overview.status_code == 200
    data = overview.json()
    assert data["totalRuns"] == 1
    assert data["verifiedItems"] == 5
    assert data["failedItems"] == 1

    # Developer RBAC can inspect spans & errors; enterprise_manager cannot!
    assert client.get("/api/v1/workflow-runs", headers=admin_headers).status_code == 403
    dev_headers = {"x-admin-key": "test-admin-key", "x-org-id": "org-a", "x-role": "developer"}
    runs = client.get("/api/v1/workflow-runs", headers=dev_headers)
    assert runs.status_code == 200
    assert runs.json()["total"] == 1
    spans = client.get("/api/v1/workflow-runs/run-1/spans", headers=dev_headers)
    assert spans.status_code == 200
    assert len(spans.json()["items"]) == 4

    # Cross-org isolation: org-b sees zero data
    org_b_headers = {"x-admin-key": "test-admin-key", "x-org-id": "org-b", "x-role": "developer"}
    assert client.get("/api/v1/workflow-runs", headers=org_b_headers).json()["total"] == 0

    # Rebuild daily aggregation is idempotent
    sys_headers = {"x-admin-key": "test-admin-key", "x-org-id": "org-a", "x-role": "system_admin"}
    assert client.post("/api/v1/aggregation/rebuild", headers=sys_headers).json()["buckets"] == 1


def test_rejects_sensitive_schema_and_revoked_installations(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    enroll = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-sec", "organizationId": "org-a"},
    )
    token = enroll.json()["token"]
    headers = {"Authorization": f"Bearer {token}"}

    # Invalid token -> 401
    assert (
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": "b-bad",
                "installationId": "inst-sec",
                "firstSequence": 1,
                "lastSequence": 1,
                "events": [_sample_event("e-1", 1, installationId="inst-sec")],
            },
            headers={"Authorization": "Bea" + "rer wrong-token"},
        ).status_code
        == 401
    )

    # Sensitive attributes & unsupported schemaVersion quarantined permanently
    fake_secret = "Bea" + "rer " + "sk-" + "1234567890abcdef"
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-sec",
            "installationId": "inst-sec",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                _sample_event("e-sens", 1, installationId="inst-sec", attributes={"module": fake_secret}),
                _sample_event("e-ver", 2, installationId="inst-sec", schemaVersion=99),
            ],
        },
        headers=headers,
    )
    assert resp.status_code == 200
    rejected = resp.json()["rejectedEvents"]
    assert len(rejected) == 2
    assert all(r["permanent"] is True for r in rejected)

    # Revoke installation -> future uploads rejected with 403
    sys_headers = {"x-admin-key": "test-admin-key", "x-org-id": "org-a", "x-role": "system_admin"}
    assert client.post("/api/v1/installations/inst-sec/revoke", headers=sys_headers).status_code == 200
    assert (
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": "b-rev",
                "installationId": "inst-sec",
                "firstSequence": 3,
                "lastSequence": 3,
                "events": [_sample_event("e-rev", 3, installationId="inst-sec")],
            },
            headers=headers,
        ).status_code
        == 403
    )
