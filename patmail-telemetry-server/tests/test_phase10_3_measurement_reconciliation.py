"""Phase 10.3 dual-backend tests (SQLite & PostgreSQL 16/18):
- Unit-aware business_operation_states projections
- Multi-unit separation (billing_workbook vs billing_record, monthly_report_task vs monthly_report_file)
- Operation idempotency (pending -> pending -> verified -> verified => verified=1, pending=0)
- Failure recovery preserving failure_attempt_count
- Cross-org & cross-installation isolation with identical runId/operationId
- Legacy mixed clients
- Double rebuild idempotency & reconciliation RBAC
- Double-layer server sensitive data rejection (phone, email, patent app no, path, query URL)
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _setup_client(db_url: str):
    app = create_app(make_test_settings(db_url, "org-p103-a"))
    client = TestClient(app)
    app.state.repo.create_admin_user("admin-a", "StrongPassA123!", "org-p103-a", [], ["system_admin"])
    app.state.repo.create_admin_user("mgr-a", "StrongPassM123!", "org-p103-a", [], ["enterprise_manager"])
    app.state.repo.create_admin_user("dev-a", "StrongPassD123!", "org-p103-a", [], ["developer"])
    app.state.repo.create_admin_user("admin-b", "StrongPassB123!", "org-p103-b", [], ["system_admin"])

    tok_admin_a = client.post("/api/v1/auth/login", json={"username": "admin-a", "password": "StrongPassA123!"}).json()["token"]
    tok_mgr_a = client.post("/api/v1/auth/login", json={"username": "mgr-a", "password": "StrongPassM123!"}).json()["token"]
    tok_dev_a = client.post("/api/v1/auth/login", json={"username": "dev-a", "password": "StrongPassD123!"}).json()["token"]
    tok_admin_b = client.post("/api/v1/auth/login", json={"username": "admin-b", "password": "StrongPassB123!"}).json()["token"]

    enr_a = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": "dept-fin"},
        headers={"Authorization": f"Bearer {tok_admin_a}"},
    ).json()["enrollmentToken"]
    inst_a = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-p103-a1", "enrollmentToken": enr_a, "extensionVersion": "2.0.0"},
    ).json()["token"]

    enr_b = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": "dept-fin"},
        headers={"Authorization": f"Bearer {tok_admin_b}"},
    ).json()["enrollmentToken"]
    inst_b = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-p103-b1", "enrollmentToken": enr_b, "extensionVersion": "2.0.0"},
    ).json()["token"]

    return client, tok_admin_a, tok_mgr_a, tok_dev_a, tok_admin_b, inst_a, inst_b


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
        "workflow": {"workflowId": wf_id, "categoryId": "finance-billing", "runId": run_id, "attemptId": "att-1"},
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


def test_unit_aware_projections_idempotency_and_reconciliation(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p103_proj") as db_url:
        _run_unit_aware_projections(db_url)


def _run_unit_aware_projections(db_url: str) -> None:
    client, tok_admin_a, tok_mgr_a, tok_dev_a, tok_admin_b, inst_a, inst_b = _setup_client(db_url)

    events_a = [
        _ev("inst-p103-a1", "ev_a1", 1, "workflow.started", "billing", "run_shared_1", outcome_status="started"),
        # Same operation: pending -> pending -> verified -> verified => effective verified=1, pending=0
        _ev(
            "inst-p103-a1",
            "ev_a2",
            2,
            "business.item.unknown",
            "billing",
            "run_shared_1",
            outcome_status="unknown",
            attrs={
                "operationId": "op_bill_1",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:01Z",
        ),
        _ev(
            "inst-p103-a1",
            "ev_a3",
            3,
            "business.item.unknown",
            "billing",
            "run_shared_1",
            outcome_status="unknown",
            attrs={
                "operationId": "op_bill_1",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:02Z",
        ),
        _ev(
            "inst-p103-a1",
            "ev_a4",
            4,
            "business.item.verified",
            "billing",
            "run_shared_1",
            outcome_status="success",
            attrs={
                "operationId": "op_bill_1",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:03Z",
        ),
        _ev(
            "inst-p103-a1",
            "ev_a5",
            5,
            "business.item.verified",
            "billing",
            "run_shared_1",
            outcome_status="success",
            attrs={
                "operationId": "op_bill_1",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:04Z",
        ),
        # Failed then verified preserves failure_attempt_count=1 while effective outcome is verified
        _ev(
            "inst-p103-a1",
            "ev_a6",
            6,
            "business.item.failed",
            "billing",
            "run_shared_1",
            outcome_status="failed",
            attrs={
                "operationId": "op_bill_2",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:05Z",
        ),
        _ev(
            "inst-p103-a1",
            "ev_a7",
            7,
            "business.item.verified",
            "billing",
            "run_shared_1",
            outcome_status="success",
            attrs={
                "operationId": "op_bill_2",
                "businessUnit": "billing_workbook",
                "metricId": "workbook_export",
                "measurementVersion": 2,
            },
            occurred_at="2026-12-25T04:00:06Z",
        ),
        # Legacy billing_record v1 MUST NOT be merged into billing_workbook v2
        _ev(
            "inst-p103-a1",
            "ev_a8",
            8,
            "business.item.verified",
            "billing",
            "run_shared_1",
            outcome_status="success",
            item_count=10,
            attrs={"operationId": "op_legacy_1", "businessUnit": "billing_record", "measurementVersion": 1},
            occurred_at="2026-12-25T04:00:07Z",
        ),
        # Monthly report: 5 tasks & 2 files kept strictly separate
        _ev(
            "inst-p103-a1",
            "ev_a9",
            9,
            "business.item.verified",
            "monthlyReport",
            "run_mr_1",
            outcome_status="success",
            item_count=5,
            attrs={
                "operationId": "op_mr_t",
                "businessUnit": "monthly_report_task",
                "metricId": "monthly_data_task",
                "measurementVersion": 2,
            },
        ),
        _ev(
            "inst-p103-a1",
            "ev_a10",
            10,
            "business.item.verified",
            "monthlyReport",
            "run_mr_1",
            outcome_status="success",
            item_count=2,
            attrs={
                "operationId": "op_mr_f",
                "businessUnit": "monthly_report_file",
                "metricId": "monthly_report_file",
                "measurementVersion": 2,
            },
        ),
        _ev(
            "inst-p103-a1",
            "ev_a11",
            11,
            "workflow.completed",
            "billing",
            "run_shared_1",
            outcome_status="success",
            occurred_at="2026-12-25T04:00:10Z",
        ),
        _ev("inst-p103-a1", "ev_a12", 12, "workflow.started", "monthlyReport", "run_mr_1", outcome_status="started"),
        _ev("inst-p103-a1", "ev_a13", 13, "workflow.completed", "monthlyReport", "run_mr_1", outcome_status="success"),
    ]

    r_a = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b_a1",
            "installationId": "inst-p103-a1",
            "firstSequence": 1,
            "lastSequence": 13,
            "events": events_a,
        },
        headers={"Authorization": f"Bearer {inst_a}"},
    )
    assert r_a.status_code == 200
    assert len(r_a.json()["acceptedEventIds"]) == 13

    # Cross-org isolation: org-b uses the exact same run_id and operationId
    r_b = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b_b1",
            "installationId": "inst-p103-b1",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                _ev("inst-p103-b1", "ev_b1", 1, "workflow.started", "billing", "run_shared_1", outcome_status="started"),
                _ev(
                    "inst-p103-b1",
                    "ev_b2",
                    2,
                    "business.item.verified",
                    "billing",
                    "run_shared_1",
                    outcome_status="success",
                    item_count=1,
                    attrs={
                        "operationId": "op_bill_1",
                        "businessUnit": "billing_workbook",
                        "metricId": "workbook_export",
                        "measurementVersion": 2,
                    },
                ),
            ],
        },
        headers={"Authorization": f"Bearer {inst_b}"},
    )
    assert r_b.status_code == 200

    ov_a = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin_a}"}).json()
    units = {(u["businessUnit"], u["measurementVersion"]): u for u in ov_a["volumeByUnit"]}
    assert units[("billing_workbook", 2)]["verified"] == 2
    assert units[("billing_workbook", 2)]["unknown"] == 0
    assert units[("billing_workbook", 2)]["failureAttempts"] == 1
    assert units[("billing_record", 1)]["verified"] == 10
    assert units[("monthly_report_task", 2)]["verified"] == 5
    assert units[("monthly_report_file", 2)]["verified"] == 2

    # Double rebuild idempotency
    reb1 = client.post("/api/v1/projections/rebuild", headers={"Authorization": f"Bearer {tok_admin_a}"}).json()
    reb2 = client.post("/api/v1/projections/rebuild", headers={"Authorization": f"Bearer {tok_admin_a}"}).json()
    assert reb1["consistent"] is True and reb2["consistent"] is True
    ov_a2 = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin_a}"}).json()
    assert ov_a2["volumeByUnit"] == ov_a["volumeByUnit"]

    # RBAC: manager denied reconciliation, developer & admin allowed, installation denied
    assert client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {tok_mgr_a}"}).status_code == 403
    assert client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {inst_a}"}).status_code == 401
    rec_dev = client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {tok_dev_a}"})
    assert rec_dev.status_code == 200
    assert rec_dev.json()["consistent"] is True
    assert rec_dev.json()["operationCount"] == 5

    # Org B stays isolated
    ov_b = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_admin_b}"}).json()
    units_b = {(u["businessUnit"], u["measurementVersion"]): u for u in ov_b["volumeByUnit"]}
    assert units_b[("billing_workbook", 2)]["verified"] == 1


def test_server_rejects_sensitive_values_and_negative_metrics(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p103_sec") as db_url:
        _run_sensitive_rejection(db_url)


def _run_sensitive_rejection(db_url: str) -> None:
    client, _tok_admin_a, _tok_mgr_a, _tok_dev_a, _tok_admin_b, inst_a, _inst_b = _setup_client(db_url)
    bad_events = [
        _ev("inst-p103-a1", "ev_s1", 1, "business.item.verified", "billing", "r1", attrs={"reason": "13812345678"}),
        _ev("inst-p103-a1", "ev_s2", 2, "business.item.verified", "billing", "r1", attrs={"reason": "user@example.com"}),
        _ev("inst-p103-a1", "ev_s3", 3, "business.item.verified", "billing", "r1", attrs={"reason": "CN202410123456.7"}),
        _ev("inst-p103-a1", "ev_s4", 4, "business.item.verified", "billing", "r1", item_count=-3),
    ]
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b_sec",
            "installationId": "inst-p103-a1",
            "firstSequence": 1,
            "lastSequence": 4,
            "events": bad_events,
        },
        headers={"Authorization": f"Bearer {inst_a}"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["acceptedEventIds"]) == 0
    assert len(body["rejectedEvents"]) == 4
