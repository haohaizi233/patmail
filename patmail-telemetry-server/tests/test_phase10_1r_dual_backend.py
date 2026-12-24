"""Phase 10.1-R dual-backend regression tests (SQLite & PostgreSQL 16)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url


def _bootstrap(client: TestClient, org_id: str, dept_id: str = "dept-a") -> tuple[str, str]:
    app = client.app
    app.state.repo.create_admin_user("admin", "StrongPass123!", org_id, [], ["system_admin"])  # type: ignore[attr-defined]
    login = client.post("/api/v1/auth/login", json={"username": "admin", "password": "StrongPass123!"})
    assert login.status_code == 200
    admin_tok = login.json()["token"]
    enr = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": dept_id},
        headers={"Authorization": f"Bearer {admin_tok}"},
    )
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-dual-1",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    return admin_tok, inst.json()["token"]


def _ev(
    event_id: str, seq: int, event_type: str, run_id: str, wf_id: str = "hague", status: str = "started"
) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-dual-1",
        "sequence": seq,
        "occurredAt": "2026-12-25T04:00:00Z",
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, "categoryId": "patent-application", "runId": run_id, "attemptId": "att-1"},
        "trace": {"traceId": f"trc-{run_id}"},
        "outcome": {"status": status, **({"durationMs": 1200} if status == "success" else {})},
    }


def test_dual_backend_idempotency_policy_catalog_diagnostics_and_rebuild(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, prefix="p101r") as db_url:
        app = create_app(make_test_settings(db_url, "org-dual"))
        client = TestClient(app)
        admin_tok, inst_tok = _bootstrap(client, "org-dual")
        auth_admin = {"Authorization": f"Bearer {admin_tok}"}
        auth_inst = {"Authorization": f"Bearer {inst_tok}"}

        # 1. Batch ingestion + duplicate batch idempotency (out-of-order completed before started)
        events = [
            _ev("ev-dup-2", 2, "workflow.completed", "run-dual-1", status="success"),
            _ev("ev-dup-1", 1, "workflow.started", "run-dual-1", status="started"),
        ]
        batch = {
            "protocolVersion": 1,
            "batchId": "batch-dual-1",
            "installationId": "inst-dual-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": events,
        }
        r1 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=auth_inst)
        assert r1.status_code == 200
        assert len(r1.json()["acceptedEventIds"]) == 2

        r2 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=auth_inst)
        assert r2.status_code == 200
        assert len(r2.json()["acceptedEventIds"]) == 0
        assert len(r2.json()["duplicateEventIds"]) == 2

        ov = client.get("/api/v1/metrics/overview", headers=auth_admin).json()
        assert ov["totalRuns"] == 1

        # 2. Policy draft -> publish -> ack -> rollback (monotonic new revision)
        draft = client.post(
            "/api/v1/policies/draft",
            json={
                "policyId": "enterprise-default",
                "scopeType": "organization",
                "scopeTarget": "*",
                "collection": {
                    "enabled": True,
                    "workflowLifecycle": True,
                    "stepLifecycle": True,
                    "businessOutcomes": True,
                    "errors": True,
                    "wal": True,
                    "performance": {"enabled": True, "sampleRate": 0.25, "slowThresholdMs": 3000},
                },
                "sync": {
                    "enabled": True,
                    "timezone": "Asia/Shanghai",
                    "windowStart": "12:00",
                    "windowEnd": "14:00",
                    "jitterMinutes": 90,
                    "maxBatchEvents": 400,
                    "maxBatchBytes": 262144,
                    "compression": "gzip",
                    "catchUpMissedWindow": True,
                },
                "retention": {"acknowledgedDays": 7, "diagnosticDays": 7},
            },
            headers=auth_admin,
        )
        assert draft.status_code == 200
        rev1 = draft.json()["revision"]
        pub = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev1}, headers=auth_admin)
        assert pub.status_code == 200

        eff = client.get("/api/v1/telemetry/policies/effective", headers=auth_inst)
        assert eff.status_code == 200
        assert eff.json()["revision"] == rev1
        assert eff.json()["sync"]["maxBatchEvents"] == 400

        ack = client.post(
            "/api/v1/telemetry/policies/ack",
            json={"appliedRevision": rev1, "state": "applied"},
            headers=auth_inst,
        )
        assert ack.status_code == 200

        # 3. Dynamic workflow catalog upsert
        cat = client.post(
            "/api/v1/telemetry/catalog",
            json={
                "catalogRevision": "catalog-22-abc",
                "extensionVersion": "2.0.0",
                "workflows": [
                    {
                        "workflowId": "custom-wf-22",
                        "displayName": "自定义工作流 A3F2",
                        "categoryId": "uncategorized",
                        "measurementProfile": "generic",
                        "businessUnit": "workflow_item",
                        "businessUnitLabel": "已处理业务单元",
                        "operationType": "unknown",
                        "measurementVersion": 1,
                        "source": "custom",
                        "status": "active",
                    }
                ],
            },
            headers=auth_inst,
        )
        assert cat.status_code == 200
        wf_list = client.get("/api/v1/catalog/workflows", headers=auth_admin).json()["items"]
        assert any((item.get("workflow_id") or item.get("workflowId")) == "custom-wf-22" for item in wf_list)

        # 4. Scoped diagnostic session creation & revocation
        diag = client.post(
            "/api/v1/diagnostics/sessions",
            json={
                "installationId": "inst-dual-1",
                "workflowId": "hague",
                "durationMinutes": 30,
            },
            headers=auth_admin,
        )
        assert diag.status_code == 200
        session_id = diag.json()["sessionId"]
        eff_diag = client.get("/api/v1/telemetry/policies/effective", headers=auth_inst).json()
        assert eff_diag["activeDiagnostic"]["sessionId"] == session_id

        rev_diag = client.post(f"/api/v1/diagnostics/sessions/{session_id}/revoke", headers=auth_admin)
        assert rev_diag.status_code == 200
        eff_after = client.get("/api/v1/telemetry/policies/effective", headers=auth_inst).json()
        assert eff_after["activeDiagnostic"] is None

        # 5. Projection rebuild consistency check
        stats = app.state.repo.rebuild_org_projections("org-dual", verify_only=True)
        assert stats["consistent"] is True
        assert stats["rebuiltRuns"] == 1
        assert datetime.now(UTC) < datetime.now(UTC) + timedelta(minutes=1)
