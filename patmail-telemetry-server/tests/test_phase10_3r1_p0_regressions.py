"""Phase 10.3-R1 Stage 0: Regression tests for P0-501, P0-502, P0-503, and P0-504."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str):
    app = create_app(make_test_settings(db_url, "org-r1"))
    client = TestClient(app)
    app.state.repo.create_admin_user("admin-r1", "StrongPassR1!", "org-r1", [], ["system_admin"])
    tok_admin = client.post("/api/v1/auth/login", json={"username": "admin-r1", "password": "StrongPassR1!"}).json()["token"]
    enr = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": "dept-ops"},
        headers={"Authorization": f"Bearer {tok_admin}"},
    ).json()["enrollmentToken"]
    tok_inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-r1-1", "enrollmentToken": enr, "extensionVersion": "2.0.0"},
    ).json()["token"]
    return app, client, tok_admin, tok_inst


def _ev(
    inst_id: str,
    event_id: str,
    seq: int,
    event_type: str,
    wf_id: str,
    run_id: str,
    *,
    outcome_status: str = "success",
    item_count: int = 1,
    attrs: dict | None = None,
    occurred_at: str = "2026-12-25T04:00:00Z",
) -> dict:
    payload: dict = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": "warning" if outcome_status == "failed" else "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, "categoryId": "ops", "runId": run_id, "attemptId": "att-1"},
        "trace": {"traceId": f"trc_{run_id}"},
        "outcome": {
            "status": outcome_status,
            "certainty": "confirmed" if outcome_status in {"success", "failed"} else "unconfirmed",
        },
    }
    if event_type.startswith("business.item."):
        payload["metrics"] = {"itemCount": item_count}
    if attrs:
        payload["attributes"] = attrs
    return payload


def _ingest(client: TestClient, tok_inst: str, batch_id: str, inst_id: str, events: list[dict]):
    return client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": batch_id,
            "installationId": inst_id,
            "firstSequence": events[0]["sequence"],
            "lastSequence": events[-1]["sequence"],
            "events": events,
        },
        headers={"Authorization": f"Bearer {tok_inst}"},
    )


def test_p0_501_duplicate_verified_same_operation_id(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p0_501") as db_url:
        _, client, tok_admin, tok_inst = _setup(db_url)
        events = [
            _ev("inst-r1-1", "ev-1", 1, "workflow.started", "billing", "run-b1", outcome_status="started"),
            _ev(
                "inst-r1-1",
                "ev-2",
                2,
                "business.item.verified",
                "billing",
                "run-b1",
                item_count=1,
                attrs={
                    "operationId": "op_b1",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-r1-1",
                "ev-3",
                3,
                "business.item.verified",
                "billing",
                "run-b1",
                item_count=1,
                attrs={
                    "operationId": "op_b1",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-r1-1", "ev-4", 4, "workflow.completed", "billing", "run-b1", outcome_status="success"),
        ]
        assert _ingest(client, tok_inst, "b-501", "inst-r1-1", events).status_code == 200
        overview = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        rec = client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        # Same operationId must count as 1 everywhere (overview, volumeByUnit, reconciliation, workflow metrics).
        assert overview["verifiedItems"] == 1
        assert rec["verifiedCount"] == 1
        wf_metrics = client.get("/api/v1/metrics/workflows", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        wf_list = wf_metrics["items"] if isinstance(wf_metrics, dict) else wf_metrics
        billing = next(w for w in wf_list if w["workflowId"] == "billing")
        assert billing["verifiedItems"] == 1


def test_p0_502_reconciliation_detects_cleared_business_operation_states(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p0_502") as db_url:
        app, client, tok_admin, tok_inst = _setup(db_url)
        events = [
            _ev("inst-r1-1", "ev-1", 1, "workflow.started", "billing", "run-b2", outcome_status="started"),
            _ev(
                "inst-r1-1",
                "ev-2",
                2,
                "business.item.verified",
                "billing",
                "run-b2",
                item_count=1,
                attrs={
                    "operationId": "op_b2",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-r1-1", "ev-3", 3, "workflow.completed", "billing", "run-b2", outcome_status="success"),
        ]
        assert _ingest(client, tok_inst, "b-502", "inst-r1-1", events).status_code == 200
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("DELETE FROM business_operation_states")
        rec = client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        assert rec["consistent"] is False
        assert rec["projectionDriftCount"] >= 1
        assert rec["missingOperationCount"] >= 1


def test_p0_503_unregistered_unit_and_metric_rejected(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p0_503") as db_url:
        _, client, tok_admin, tok_inst = _setup(db_url)
        events = [
            _ev("inst-r1-1", "ev-1", 1, "workflow.started", "billing", "run-b3", outcome_status="started"),
            _ev(
                "inst-r1-1",
                "ev-2",
                2,
                "business.item.verified",
                "billing",
                "run-b3",
                item_count=999,
                attrs={
                    "operationId": "op_bad",
                    "metricId": "unsupported_metric",
                    "businessUnit": "unregistered_unit",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-r1-1", "ev-3", 3, "workflow.completed", "billing", "run-b3", outcome_status="success"),
        ]
        resp = _ingest(client, tok_inst, "b-503", "inst-r1-1", events)
        assert resp.status_code == 200
        body = resp.json()
        assert "ev-2" not in body["acceptedEventIds"]
        assert any(r["eventId"] == "ev-2" and r["permanent"] is True for r in body["rejectedEvents"])
        overview = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        assert overview["verifiedItems"] == 0


def test_p0_504_multi_metric_same_operation_id_preserved(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p0_504") as db_url:
        _, client, tok_admin, tok_inst = _setup(db_url)
        events = [
            _ev("inst-r1-1", "ev-1", 1, "workflow.started", "monthlyReport", "run-m1", outcome_status="started"),
            _ev(
                "inst-r1-1",
                "ev-2",
                2,
                "business.item.verified",
                "monthlyReport",
                "run-m1",
                item_count=5,
                attrs={
                    "operationId": "op_m1",
                    "metricId": "monthly_data_task",
                    "businessUnit": "monthly_report_task",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-r1-1",
                "ev-3",
                3,
                "business.item.verified",
                "monthlyReport",
                "run-m1",
                item_count=2,
                attrs={
                    "operationId": "op_m1",
                    "metricId": "monthly_report_file",
                    "businessUnit": "monthly_report_file",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-r1-1", "ev-4", 4, "workflow.completed", "monthlyReport", "run-m1", outcome_status="success"),
        ]
        assert _ingest(client, tok_inst, "b-504", "inst-r1-1", events).status_code == 200
        overview = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin}"}).json()
        units = {(u["metricId"], u["businessUnit"]): u["verified"] for u in overview["volumeByUnit"]}
        assert units.get(("monthly_data_task", "monthly_report_task")) == 5
        assert units.get(("monthly_report_file", "monthly_report_file")) == 2
