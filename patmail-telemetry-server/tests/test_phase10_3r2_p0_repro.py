"""Phase 10.3-R2 Stage 0 fail-first reproduction tests for R601, R602, R603.

Must fail on baseline 67bd2ee8 before production fixes are applied.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str, org_id: str = "org-r2"):
    app = create_app(make_test_settings(db_url, org_id))
    client = TestClient(app)
    app.state.repo.create_admin_user("adm", "StrongPassR2!", org_id, [], ["system_admin"])
    tok_adm = client.post("/api/v1/auth/login", json={"username": "adm", "password": "StrongPassR2!"}).json()["token"]
    enr = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": "dept-a"},
        headers={"Authorization": f"Bearer {tok_adm}"},
    ).json()["enrollmentToken"]
    tok_i1 = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-1", "enrollmentToken": enr, "extensionVersion": "2.0.0"},
    ).json()["token"]
    return app, client, tok_adm, tok_i1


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
        "severity": "error" if outcome_status == "failed" else "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, "categoryId": "finance", "runId": run_id, "attemptId": "att-1"},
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


def _ingest(client: TestClient, tok: str, batch_id: str, inst_id: str, events: list[dict]):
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
        headers={"Authorization": f"Bearer {tok}"},
    )


def test_r601_incomplete_and_unclassified_events_do_not_pollute_official_metrics(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r601_repro") as db_url:
        _app, client, tok_adm, tok_i1 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        events = [
            _ev("inst-1", "r601-1", 1, "workflow.started", "billing", "run-r601", outcome_status="started"),
            _ev(
                "inst-1",
                "r601-valid",
                2,
                "business.item.verified",
                "billing",
                "run-r601",
                item_count=1,
                attrs={
                    "operationId": "op-valid-1",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            # Missing metricId, keeping businessUnit & v2 & itemCount=999
            _ev(
                "inst-1",
                "r601-no-metric",
                3,
                "business.item.verified",
                "billing",
                "run-r601",
                item_count=999,
                attrs={
                    "operationId": "op-x-nom",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            # Missing ALL measurement attributes with itemCount=999
            _ev(
                "inst-1",
                "r601-no-attrs",
                4,
                "business.item.verified",
                "billing",
                "run-r601",
                item_count=999,
                attrs={"operationId": "op-x-empty"},
            ),
            _ev("inst-1", "r601-end", 5, "workflow.completed", "billing", "run-r601", outcome_status="success"),
        ]
        resp = _ingest(client, tok_i1, "b-r601", "inst-1", events)
        assert resp.status_code == 200

        ov = client.get("/api/v1/metrics/overview", headers=h).json()
        rec = client.get("/api/v1/reconciliation", headers=h).json()

        assert ov["verifiedItems"] == 1, f"official verifiedItems polluted: {ov['verifiedItems']}"
        assert rec["verifiedCount"] == 1, f"reconciliation verifiedCount polluted: {rec['verifiedCount']}"
        wb_units = [u for u in ov.get("volumeByUnit", []) if u["businessUnit"] == "billing_workbook"]
        assert sum(u["verified"] for u in wb_units) == 1


def test_r602_tampered_run_status_detected_by_reconciliation(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r602_repro") as db_url:
        app, client, tok_adm, tok_i1 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        events = [
            _ev("inst-1", "r602-1", 1, "workflow.started", "billing", "run-r602", outcome_status="started"),
            _ev(
                "inst-1",
                "r602-2",
                2,
                "business.item.verified",
                "billing",
                "run-r602",
                item_count=1,
                attrs={
                    "operationId": "op-r602",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-1", "r602-3", 3, "workflow.completed", "billing", "run-r602", outcome_status="success"),
        ]
        assert _ingest(client, tok_i1, "b-r602", "inst-1", events).status_code == 200

        with app.state.db.transaction() as conn:
            conn.cursor().execute(
                app.state.db.adapt_sql("UPDATE workflow_runs_v2 SET status = ? WHERE run_id = ?"),
                ("failed", "run-r602"),
            )

        rec = client.get("/api/v1/reconciliation", headers=h).json()
        assert rec["consistent"] is False, f"expected inconsistent after run status tamper, got {rec}"
        assert rec["status"] == "inconsistent"
        assert rec["projectionDriftCount"] >= 1
        codes = {d["code"] for d in rec.get("diagnostics", [])}
        assert "RUN_STATUS_MISMATCH" in codes, f"missing RUN_STATUS_MISMATCH in {codes}"


def test_r603_measurement_version_filter_empty_and_consistent(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r603_repro") as db_url:
        _app, client, tok_adm, tok_i1 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        events = [
            _ev("inst-1", "r603-1", 1, "workflow.started", "billing", "run-r603", outcome_status="started"),
            _ev(
                "inst-1",
                "r603-2",
                2,
                "business.item.verified",
                "billing",
                "run-r603",
                item_count=1,
                attrs={
                    "operationId": "op-r603",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-1", "r603-3", 3, "workflow.completed", "billing", "run-r603", outcome_status="success"),
        ]
        assert _ingest(client, tok_i1, "b-r603", "inst-1", events).status_code == 200

        rec_v1 = client.get("/api/v1/reconciliation?measurementVersion=1", headers=h).json()
        assert rec_v1["consistent"] is True, f"v1 filter falsely inconsistent: {rec_v1}"
        assert rec_v1["expectedOperationCount"] == 0
        assert rec_v1["actualOperationCount"] == 0
        assert rec_v1["missingOperationCount"] == 0
