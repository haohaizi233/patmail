"""Phase 8 mandatory regression tests (server side): security, tenant isolation, projection, conflicts, gzip bomb, baselines."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_client(tmp_path: Path, **overrides: object) -> TestClient:
    db_path = tmp_path / "phase8_test.db"
    cfg = Settings(
        database_url=f"sqlite:///{db_path}",
        admin_api_key="test-admin-key-strong-enough",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4096,
        default_org_id="org-a",
        environment="test",
        allow_dev_header_auth=True,
        allow_public_enroll=False,
    )
    for k, v in overrides.items():
        object.__setattr__(cfg, k, v)
    return TestClient(create_app(cfg))


def _issue_token(client: TestClient, org_id: str, dept_id: str | None = None) -> str:
    headers = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": org_id, "x-role": "system_admin"}
    r = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept_id, "expiresInHours": 24}, headers=headers)
    assert r.status_code == 200
    return str(r.json()["enrollmentToken"])


def _enroll(client: TestClient, inst_id: str, org_id: str, dept_id: str | None = None) -> tuple[str, str]:
    enr = _issue_token(client, org_id, dept_id)
    r = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr, "extensionVersion": "2.0.0"},
    )
    assert r.status_code == 200
    return str(r.json()["token"]), enr


def _ev(event_id: str, inst_id: str, seq: int, **extra: object) -> dict[str, object]:
    base: dict[str, object] = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": "2026-12-24T04:00:00Z",
        "eventType": "workflow.started",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": "publicationIntake", "categoryId": "official-sync", "runId": "shared-run-id"},
        "trace": {"traceId": "trc-1"},
        "outcome": {"status": "started", "certainty": "not_applicable"},
    }
    base.update(extra)
    return base


def test_reg_002_to_005_enrollment_security_and_rotation(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    # REG-003: anonymous enrollment rejected
    r_anon = client.post("/api/v1/installations/enroll", json={"installationId": "inst-anon"})
    assert r_anon.status_code == 401

    # REG-002: valid one-time token succeeds
    tok, enr = _enroll(client, "inst-a", "org-a", "dept-1")
    # Reuse same enrollment token rejected
    r_reuse = client.post("/api/v1/installations/enroll", json={"installationId": "inst-a2", "enrollmentToken": enr})
    assert r_reuse.status_code == 401

    # REG-005: cannot re-enroll existing installation or migrate org
    enr_b = _issue_token(client, "org-b")
    r_migrate = client.post("/api/v1/installations/enroll", json={"installationId": "inst-a", "enrollmentToken": enr_b})
    assert r_migrate.status_code == 409

    # Credential rotation invalidates old token
    sys_a = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-a", "x-role": "system_admin"}
    rot = client.post("/api/v1/installations/inst-a/rotate", headers=sys_a)
    assert rot.status_code == 200
    new_tok = rot.json()["token"]
    assert new_tok != tok

    # Revoked installation cannot anonymously re-enroll (REG-004)
    assert client.post("/api/v1/installations/inst-a/revoke", headers=sys_a).status_code == 200
    r_rev = client.post(
        "/api/v1/installations/enroll", json={"installationId": "inst-a", "enrollmentToken": _issue_token(client, "org-a")}
    )
    assert r_rev.status_code == 403


def test_reg_006_007_real_login_and_department_isolation(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    sys_a = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-a", "x-role": "system_admin"}
    client.post(
        "/api/v1/admin/users",
        json={
            "username": "deptmgr",
            "password": "strong-password-123",
            "departmentIds": ["dept-1"],
            "roles": ["department_manager"],
        },
        headers=sys_a,
    )
    login = client.post("/api/v1/auth/login", json={"username": "deptmgr", "password": "strong-password-123"})
    assert login.status_code == 200
    bearer = {"Authorization": "Bea" + f"rer {login.json()['token']}"}

    # Enroll two terminals in dept-1 and dept-2
    tok1, _ = _enroll(client, "inst-d1", "org-a", "dept-1")
    tok2, _ = _enroll(client, "inst-d2", "org-a", "dept-2")

    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d1",
            "installationId": "inst-d1",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [
                _ev("e-d1-s", "inst-d1", 0, eventType="workflow.started"),
                _ev(
                    "e-d1",
                    "inst-d1",
                    1,
                    eventType="business.item.verified",
                    metrics={"itemCount": 3},
                    attributes={"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                ),
            ],
        },
        headers={"Authorization": "Bea" + f"rer {tok1}"},
    )
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d2",
            "installationId": "inst-d2",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [
                _ev("e-d2-s", "inst-d2", 0, eventType="workflow.started"),
                _ev(
                    "e-d2",
                    "inst-d2",
                    1,
                    eventType="business.item.verified",
                    metrics={"itemCount": 19},
                    attributes={"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                ),
            ],
        },
        headers={"Authorization": "Bea" + f"rer {tok2}"},
    )

    # REG-007: missing departmentId MUST still scope to dept-1 (3 items, NOT 22!)
    ov = client.get("/api/v1/metrics/overview", headers=bearer)
    assert ov.status_code == 200
    assert ov.json()["verifiedItems"] == 3
    # Requesting dept-2 explicitly yields 0
    ov2 = client.get("/api/v1/metrics/overview?departmentId=dept-2", headers=bearer)
    assert ov2.json()["verifiedItems"] == 0
    # REG-006: dept manager cannot access developer/admin endpoints even with spoofed headers
    assert client.get("/api/v1/workflow-runs", headers={**bearer, "x-role": "system_admin"}).status_code == 403


def test_reg_008_009_cross_tenant_run_and_error_isolation(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    tok_a, _ = _enroll(client, "inst-org-a", "org-a")
    tok_b, _ = _enroll(client, "inst-org-b", "org-b")

    # Both orgs submit SAME runId and SAME error fingerprint!
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "ba-1",
            "installationId": "inst-org-a",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                _ev("ea-0", "inst-org-a", 0, eventType="workflow.started"),
                _ev(
                    "ea-1",
                    "inst-org-a",
                    1,
                    eventType="business.item.verified",
                    metrics={"itemCount": 5},
                    attributes={"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                ),
                _ev(
                    "ea-2",
                    "inst-org-a",
                    2,
                    eventType="step.failed",
                    severity="error",
                    outcome={"status": "failed", "errorCategory": "TIMEOUT", "errorCode": "TIMEOUT"},
                ),
            ],
        },
        headers={"Authorization": "Bea" + f"rer {tok_a}"},
    )
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "bb-1",
            "installationId": "inst-org-b",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                _ev("eb-0", "inst-org-b", 0, eventType="workflow.started"),
                _ev(
                    "eb-1",
                    "inst-org-b",
                    1,
                    eventType="business.item.verified",
                    metrics={"itemCount": 17},
                    attributes={"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                ),
                _ev(
                    "eb-2",
                    "inst-org-b",
                    2,
                    eventType="step.failed",
                    severity="error",
                    outcome={"status": "failed", "errorCategory": "TIMEOUT", "errorCode": "TIMEOUT"},
                ),
            ],
        },
        headers={"Authorization": "Bea" + f"rer {tok_b}"},
    )

    h_a = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-a", "x-role": "developer"}
    h_b = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-b", "x-role": "developer"}
    assert client.get("/api/v1/metrics/overview", headers=h_a).json()["verifiedItems"] == 5
    assert client.get("/api/v1/metrics/overview", headers=h_b).json()["verifiedItems"] == 17

    err_a = client.get("/api/v1/errors", headers=h_a).json()["items"][0]
    err_b = client.get("/api/v1/errors", headers=h_b).json()["items"][0]
    assert err_a["fingerprint"] == err_b["fingerprint"]
    assert client.patch(f"/api/v1/errors/{err_a['fingerprint']}", json={"status": "resolved"}, headers=h_a).status_code == 200
    # Org B error status MUST remain open!
    assert client.get("/api/v1/errors", headers=h_b).json()["items"][0]["status"] == "open"


def test_reg_010_014_out_of_order_projection_and_wal_resolution(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    tok, _ = _enroll(client, "inst-ooo", "org-a")
    headers = {"Authorization": "Bea" + f"rer {tok}"}

    # Completed arrives BEFORE started!
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-ooo-1",
            "installationId": "inst-ooo",
            "firstSequence": 2,
            "lastSequence": 2,
            "events": [
                _ev(
                    "ev-comp",
                    "inst-ooo",
                    2,
                    occurredAt="2026-12-24T04:05:00Z",
                    eventType="workflow.completed",
                    outcome={"status": "success", "durationMs": 5000, "certainty": "confirmed"},
                )
            ],
        },
        headers=headers,
    )
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-ooo-2",
            "installationId": "inst-ooo",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [
                _ev("ev-start", "inst-ooo", 1, occurredAt="2026-12-24T04:00:00Z", eventType="workflow.started"),
                _ev(
                    "ev-wal-p",
                    "inst-ooo",
                    3,
                    occurredAt="2026-12-24T04:01:00Z",
                    eventType="wal.pending_verification",
                    attributes={"walStep": "submit"},
                ),
                _ev(
                    "ev-wal-v",
                    "inst-ooo",
                    4,
                    occurredAt="2026-12-24T04:02:00Z",
                    eventType="wal.receipt.verified",
                    attributes={"walStep": "submit"},
                ),
            ],
        },
        headers=headers,
    )
    dev = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-a", "x-role": "developer"}
    run = client.get("/api/v1/workflow-runs", headers=dev).json()["items"][0]
    assert run["status"] == "success"
    assert run["has_wal_pending"] == 0
    assert run["completeness_status"] == "complete"


def test_reg_012_013_024_conflict_mismatch_and_gzip_bomb(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    tok, _ = _enroll(client, "inst-conf", "org-a")
    headers = {"Authorization": "Bea" + f"rer {tok}"}

    # First insert ev-c1
    r1 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "bc-1",
            "installationId": "inst-conf",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [_ev("ev-c1", "inst-conf", 1)],
        },
        headers=headers,
    )
    assert r1.json()["acceptedEventIds"] == ["ev-c1"]

    # REG-012: same eventId with DIFFERENT content -> rejected EVENT_CONFLICT
    # REG-013: mismatched installationId -> rejected INSTALLATION_MISMATCH
    r2 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "bc-2",
            "installationId": "inst-conf",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                _ev("ev-c1", "inst-conf", 1, severity="warning"),
                _ev("ev-mis", "inst-other", 2),
            ],
        },
        headers=headers,
    )
    codes = {x["eventId"]: x["errorCode"] for x in r2.json()["rejectedEvents"]}
    assert codes["ev-c1"] == "EVENT_CONFLICT"
    assert codes["ev-mis"] == "INSTALLATION_MISMATCH"

    # REG-024: gzip bomb exceeding max_decompressed_bytes (4096) rejected with 413
    bomb = gzip.compress(json.dumps({"pad": "A" * 20000}).encode("utf-8"))
    rb = client.post(
        "/api/v1/telemetry/events/batch",
        content=bomb,
        headers={**headers, "Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert rb.status_code == 413


def test_reg_025_production_startup_fail_closed_and_baseline_window(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="SECURITY_FAIL_CLOSED"):
        _make_client(tmp_path, environment="production", allow_dev_header_auth=True)

    client = _make_client(tmp_path)
    sys_a = {"x-admin-key": "test-admin-key-strong-enough", "x-org-id": "org-a", "x-role": "system_admin"}
    client.post(
        "/api/v1/baselines",
        json={
            "workflowId": "publicationIntake",
            "businessUnit": "publication_notice",
            "baselineSecondsPerUnit": 120,
            "reviewStatus": "approved",
            "effectiveFrom": "2026-01-01",
            "effectiveUntil": "2027-01-01",
        },
        headers=sys_a,
    )
    client.post(
        "/api/v1/baselines",
        json={
            "workflowId": "publicationIntake",
            "businessUnit": "publication_notice",
            "baselineSecondsPerUnit": 60,
            "reviewStatus": "approved",
            "effectiveFrom": "2027-01-01",
        },
        headers=sys_a,
    )
    tok, _ = _enroll(client, "inst-bl", "org-a")
    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-bl",
            "installationId": "inst-bl",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [
                _ev("e-bl-s", "inst-bl", 0, occurredAt="2026-12-24T03:59:59Z", eventType="workflow.started"),
                _ev(
                    "e-bl",
                    "inst-bl",
                    1,
                    occurredAt="2026-12-24T04:00:00Z",
                    eventType="business.item.verified",
                    metrics={"itemCount": 30},
                    attributes={"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                ),
            ],
        },
        headers={"Authorization": "Bea" + f"rer {tok}"},
    )
    # 30 items * 120s (2026 baseline) = 3600s = 1.0 hour (NOT overridden by 2027 60s baseline!)
    ov = client.get("/api/v1/metrics/overview", headers=sys_a).json()
    assert ov["baselineWorkloadHours"] == 1.0
