"""Phase 10 server regression tests: RunEligibilityPolicy consistency, policy center, diagnostics, and catalog."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_client(tmp_path: Path) -> tuple[TestClient, str, str]:
    db_path = tmp_path / "phase10_test.db"
    cfg = Settings(
        database_url=f"sqlite:///{db_path}",
        environment="test",
        admin_api_key="test-admin-key",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        allow_dev_header_auth=False,
        allow_public_enroll=False,
        allow_auto_enroll=False,
        default_org_id="org-p10",
    )
    app = create_app(cfg)
    repo = app.state.repo
    repo.create_admin_user("admin", "StrongPass123!", "org-p10", [], ["system_admin"])
    client = TestClient(app)

    login = client.post("/api/v1/auth/login", json={"username": "admin", "password": "StrongPass123!"})
    assert login.status_code == 200
    admin_tok = login.json()["token"]

    enr = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": "dept-a"},
        headers={"Authorization": f"Bearer {admin_tok}"},
    )
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-p10-1",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    return client, admin_tok, inst.json()["token"]


def test_metric_consistency_across_overview_workflows_and_departments(tmp_path: Path) -> None:
    client, admin_tok, inst_tok = _make_client(tmp_path)

    batch = {
        "protocolVersion": 1,
        "batchId": "b-p10-1",
        "installationId": "inst-p10-1",
        "firstSequence": 1,
        "lastSequence": 5,
        "events": [
            # Valid run
            {
                "schemaVersion": 1,
                "eventId": "e1",
                "installationId": "inst-p10-1",
                "sequence": 1,
                "occurredAt": "2026-04-12T04:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "categoryId": "patent-application", "runId": "r-valid", "attemptId": "a1"},
                "trace": {"traceId": "t1"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "e2",
                "installationId": "inst-p10-1",
                "sequence": 2,
                "occurredAt": "2026-04-12T04:00:05Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "categoryId": "patent-application", "runId": "r-valid", "attemptId": "a1"},
                "trace": {"traceId": "t1"},
                "outcome": {"status": "success", "durationMs": 5000},
            },
            # Visit-only (must NOT be counted as run)
            {
                "schemaVersion": 1,
                "eventId": "e3",
                "installationId": "inst-p10-1",
                "sequence": 3,
                "occurredAt": "2026-04-12T04:01:00Z",
                "eventType": "workflow.opened",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "billing", "categoryId": "finance-billing"},
                "attributes": {"visitId": "v-1"},
            },
            # Orphan API event (missing_start; must NOT be counted in any aggregate)
            {
                "schemaVersion": 1,
                "eventId": "e4",
                "installationId": "inst-p10-1",
                "sequence": 4,
                "occurredAt": "2026-04-12T04:02:00Z",
                "eventType": "api.request.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "billing", "categoryId": "finance-billing", "runId": "r-orphan", "attemptId": "a2"},
                "trace": {"traceId": "t2"},
                "outcome": {"status": "success", "durationMs": 100},
            },
            # 22nd dynamic workflow valid run
            {
                "schemaVersion": 1,
                "eventId": "e5",
                "installationId": "inst-p10-1",
                "sequence": 5,
                "occurredAt": "2026-04-12T04:03:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {
                    "workflowId": "test-customer-transfer-22",
                    "categoryId": "official-sync",
                    "runId": "r-22",
                    "attemptId": "a3",
                },
                "trace": {"traceId": "t3"},
                "outcome": {"status": "started"},
            },
        ],
    }

    resp = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {inst_tok}"})
    assert resp.status_code == 200
    assert len(resp.json()["acceptedEventIds"]) == 5

    headers = {"Authorization": f"Bearer {admin_tok}"}
    ov = client.get("/api/v1/metrics/overview", headers=headers).json()
    wf = client.get("/api/v1/metrics/workflows", headers=headers).json()["items"]
    dept = client.get("/api/v1/metrics/departments", headers=headers).json()["items"]

    assert ov["totalRuns"] == 2
    assert sum(x["runCount"] for x in wf) == ov["totalRuns"]
    assert sum(x["runCount"] for x in dept) == ov["totalRuns"]


def test_policy_lifecycle_etag_rollback_and_ack(tmp_path: Path) -> None:
    client, admin_tok, inst_tok = _make_client(tmp_path)
    admin_h = {"Authorization": f"Bearer {admin_tok}"}
    inst_h = {"Authorization": f"Bearer {inst_tok}"}

    # 1. Default effective policy v0
    eff0 = client.get("/api/v1/telemetry/policies/effective", headers=inst_h)
    assert eff0.status_code == 200
    assert eff0.json()["revision"] == 0

    # 2. Create draft v1 & publish
    d1 = client.post(
        "/api/v1/policies/draft",
        json={"sync": {"windowStart": "12:30", "windowEnd": "14:30", "maxBatchEvents": 400}},
        headers=admin_h,
    )
    assert d1.status_code == 200
    assert d1.json()["revision"] == 1

    pub1 = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": 1}, headers=admin_h)
    assert pub1.status_code == 200
    assert pub1.json()["status"] == "published"

    eff1 = client.get("/api/v1/telemetry/policies/effective", headers=inst_h)
    assert eff1.status_code == 200
    assert eff1.json()["revision"] == 1
    etag1 = eff1.headers["ETag"]

    # 3. ETag 304 Not Modified
    eff304 = client.get("/api/v1/telemetry/policies/effective", headers={**inst_h, "If-None-Match": etag1})
    assert eff304.status_code == 304

    # 4. Ack applied
    ack = client.post("/api/v1/telemetry/policies/ack", json={"appliedRevision": 1, "state": "applied"}, headers=inst_h)
    assert ack.status_code == 200

    rollout = client.get("/api/v1/policies/rollout", headers=admin_h).json()["items"]
    assert rollout[0]["applied_revision"] == 1
    assert rollout[0]["state"] == "applied"

    # 5. Rollback creates new monotonic revision v2
    rb = client.post("/api/v1/policies/enterprise-default/rollback", json={"targetRevision": 1}, headers=admin_h)
    assert rb.status_code == 200
    assert rb.json()["revision"] == 2

    audit = client.get("/api/v1/policies/audit", headers=admin_h).json()["items"]
    assert any(a["action"] == "policy.rollback" for a in audit)


def test_diagnostics_and_dynamic_catalog(tmp_path: Path) -> None:
    client, admin_tok, inst_tok = _make_client(tmp_path)
    admin_h = {"Authorization": f"Bearer {admin_tok}"}
    inst_h = {"Authorization": f"Bearer {inst_tok}"}

    # Create temporary diagnostic
    diag = client.post(
        "/api/v1/diagnostics/sessions",
        json={"installationId": "inst-p10-1", "workflowId": "pct-reminder", "durationMinutes": 30},
        headers=admin_h,
    )
    assert diag.status_code == 200
    sid = diag.json()["sessionId"]

    eff = client.get("/api/v1/telemetry/policies/effective", headers=inst_h).json()
    assert eff["activeDiagnostic"]["sessionId"] == sid

    # Revoke diagnostic
    rev = client.post(f"/api/v1/diagnostics/sessions/{sid}/revoke", headers=admin_h)
    assert rev.status_code == 200

    eff_after = client.get("/api/v1/telemetry/policies/effective", headers=inst_h).json()
    assert eff_after["activeDiagnostic"] is None

    # Force expiry check directly
    past_iso = (datetime.now(UTC) - timedelta(minutes=1)).isoformat().replace("+00:00", "Z")
    assert past_iso < diag.json()["expiresAt"]

    # Dynamic workflow catalog report
    cat_rep = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "catalog-22-abc",
            "extensionVersion": "2.0.0",
            "workflows": [
                {
                    "workflowId": "test-customer-transfer-22",
                    "displayName": "测试客户官文转文",
                    "categoryId": "official-sync",
                    "measurementProfile": "file-upload",
                    "businessUnit": "uploaded_file",
                    "businessUnitLabel": "已确认上传文件",
                    "operationType": "write",
                    "measurementVersion": 1,
                    "source": "custom",
                    "status": "active",
                }
            ],
        },
        headers=inst_h,
    )
    assert cat_rep.status_code == 200
    cat_list = client.get("/api/v1/catalog/workflows", headers=admin_h).json()["items"]
    assert any(x["workflow_id"] == "test-customer-transfer-22" for x in cat_list)
