"""Phase 10.3-R1 comprehensive dual-backend tests (SQLite & PostgreSQL 16/18):
- S501: unified effective business outcomes across overview/workflow/department/reconciliation
- R502: independent raw-event reconciliation & fault injection (delete/tamper/extra/scope/rebuild)
- P0-503: trusted versioned measurement catalog validation, mixed batches, digest check, rollback
- P0-504: multi-metric same operationId persistence, replay idempotency, late updates
"""

from __future__ import annotations

import copy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str):
    app = create_app(make_test_settings(db_url, "org-r1f"))
    client = TestClient(app)
    app.state.repo.create_admin_user("adm", "StrongPassR1F!", "org-r1f", [], ["system_admin"])
    app.state.repo.create_admin_user("adm2", "StrongPassR2F!", "org-r2f", [], ["system_admin"])
    tok_adm = client.post("/api/v1/auth/login", json={"username": "adm", "password": "StrongPassR1F!"}).json()["token"]
    tok_adm2 = client.post("/api/v1/auth/login", json={"username": "adm2", "password": "StrongPassR2F!"}).json()["token"]

    enr1 = client.post(
        "/api/v1/enrollment-tokens", json={"departmentId": "dept-a"}, headers={"Authorization": f"Bearer {tok_adm}"}
    ).json()["enrollmentToken"]
    tok_i1 = client.post(
        "/api/v1/installations/enroll", json={"installationId": "inst-1", "enrollmentToken": enr1, "extensionVersion": "2.0.0"}
    ).json()["token"]

    enr2 = client.post(
        "/api/v1/enrollment-tokens", json={"departmentId": "dept-b"}, headers={"Authorization": f"Bearer {tok_adm}"}
    ).json()["enrollmentToken"]
    tok_i2 = client.post(
        "/api/v1/installations/enroll", json={"installationId": "inst-2", "enrollmentToken": enr2, "extensionVersion": "2.0.0"}
    ).json()["token"]

    enr3 = client.post(
        "/api/v1/enrollment-tokens", json={"departmentId": "dept-a"}, headers={"Authorization": f"Bearer {tok_adm2}"}
    ).json()["enrollmentToken"]
    tok_o2 = client.post(
        "/api/v1/installations/enroll", json={"installationId": "inst-o2", "enrollmentToken": enr3, "extensionVersion": "2.0.0"}
    ).json()["token"]
    return app, client, tok_adm, tok_adm2, tok_i1, tok_i2, tok_o2


def _ev(
    inst_id: str,
    event_id: str,
    seq: int,
    event_type: str,
    wf_id: str,
    run_id: str,
    *,
    outcome_status: str = "success",
    item_count: int | float = 1,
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


def test_s501_outcome_progression_and_cross_scope_consistency(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "s501") as db_url:
        _, client, tok_adm, tok_adm2, tok_i1, tok_i2, tok_o2 = _setup(db_url)
        b_attrs = {
            "operationId": "op_shared",
            "metricId": "workbook_export",
            "businessUnit": "billing_workbook",
            "measurementVersion": 2,
        }
        # inst-1: pending -> pending -> verified -> verified + late pending => verified=1, pending=0
        evs1 = [
            _ev("inst-1", "s1-1", 1, "workflow.started", "billing", "run-shared", outcome_status="started"),
            _ev(
                "inst-1",
                "s1-2",
                2,
                "business.item.pending",
                "billing",
                "run-shared",
                outcome_status="waiting_for_confirmation",
                attrs=b_attrs,
                occurred_at="2026-12-25T04:00:01Z",
            ),
            _ev(
                "inst-1",
                "s1-3",
                3,
                "business.item.pending",
                "billing",
                "run-shared",
                outcome_status="waiting_for_confirmation",
                attrs=b_attrs,
                occurred_at="2026-12-25T04:00:02Z",
            ),
            _ev(
                "inst-1",
                "s1-4",
                4,
                "business.item.verified",
                "billing",
                "run-shared",
                outcome_status="success",
                attrs=b_attrs,
                occurred_at="2026-12-25T04:00:03Z",
            ),
            _ev(
                "inst-1",
                "s1-5",
                5,
                "business.item.verified",
                "billing",
                "run-shared",
                outcome_status="success",
                attrs=b_attrs,
                occurred_at="2026-12-25T04:00:04Z",
            ),
            _ev(
                "inst-1",
                "s1-6",
                6,
                "business.item.pending",
                "billing",
                "run-shared",
                outcome_status="waiting_for_confirmation",
                attrs=b_attrs,
                occurred_at="2026-12-25T04:00:05Z",
            ),
            # op_retry: failed -> failed -> verified => verified=1, failed=0, failureAttempts=2
            _ev(
                "inst-1",
                "s1-7",
                7,
                "business.item.failed",
                "billing",
                "run-shared",
                outcome_status="failed",
                attrs={**b_attrs, "operationId": "op_retry"},
                occurred_at="2026-12-25T04:00:06Z",
            ),
            _ev(
                "inst-1",
                "s1-8",
                8,
                "business.item.failed",
                "billing",
                "run-shared",
                outcome_status="failed",
                attrs={**b_attrs, "operationId": "op_retry"},
                occurred_at="2026-12-25T04:00:07Z",
            ),
            _ev(
                "inst-1",
                "s1-9",
                9,
                "business.item.verified",
                "billing",
                "run-shared",
                outcome_status="success",
                attrs={**b_attrs, "operationId": "op_retry"},
                occurred_at="2026-12-25T04:00:08Z",
            ),
            _ev(
                "inst-1",
                "s1-10",
                10,
                "workflow.completed",
                "billing",
                "run-shared",
                outcome_status="success",
                occurred_at="2026-12-25T04:00:09Z",
            ),
        ]
        # inst-2: same runId & operationId => isolated per installation
        evs2 = [
            _ev("inst-2", "s2-1", 1, "workflow.started", "billing", "run-shared", outcome_status="started"),
            _ev("inst-2", "s2-2", 2, "business.item.verified", "billing", "run-shared", outcome_status="success", attrs=b_attrs),
            _ev("inst-2", "s2-3", 3, "workflow.completed", "billing", "run-shared", outcome_status="success"),
        ]
        # org-2: same operationId => isolated per org
        evs_o2 = [
            _ev("inst-o2", "o2-1", 1, "workflow.started", "billing", "run-shared", outcome_status="started"),
            _ev("inst-o2", "o2-2", 2, "business.item.verified", "billing", "run-shared", outcome_status="success", attrs=b_attrs),
            _ev("inst-o2", "o2-3", 3, "workflow.completed", "billing", "run-shared", outcome_status="success"),
        ]
        assert _ingest(client, tok_i1, "bs-1", "inst-1", evs1).status_code == 200
        assert _ingest(client, tok_i2, "bs-2", "inst-2", evs2).status_code == 200
        assert _ingest(client, tok_o2, "bs-3", "inst-o2", evs_o2).status_code == 200

        ov = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_adm}"}).json()
        assert ov["totalRuns"] == 2
        assert ov["verifiedItems"] == 3
        assert ov["pendingItems"] == 0
        assert ov["failedItems"] == 0
        assert ov["failureAttemptCount"] == 2

        wfs = client.get("/api/v1/metrics/workflows", headers={"Authorization": f"Bearer {tok_adm}"}).json()["items"]
        depts = client.get("/api/v1/metrics/departments", headers={"Authorization": f"Bearer {tok_adm}"}).json()["items"]
        rec = client.get("/api/v1/reconciliation", headers={"Authorization": f"Bearer {tok_adm}"}).json()
        assert sum(w["verifiedItems"] for w in wfs) == 3
        assert sum(d["verifiedItems"] for d in depts) == 3
        assert rec["verifiedCount"] == 3
        assert rec["consistent"] is True
        assert rec["status"] == "consistent"

        # Org 2 completely isolated
        ov2 = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_adm2}"}).json()
        assert ov2["verifiedItems"] == 1


def test_r502_fault_injection_and_rebuild_recovery(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r502") as db_url:
        app, client, tok_adm, _tok_adm2, tok_i1, tok_i2, _tok_o2 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        b_attrs = {
            "operationId": "op_f1",
            "metricId": "workbook_export",
            "businessUnit": "billing_workbook",
            "measurementVersion": 2,
        }
        evs1 = [
            _ev("inst-1", "f1-1", 1, "workflow.started", "billing", "run-f1", outcome_status="started"),
            _ev("inst-1", "f1-2", 2, "business.item.verified", "billing", "run-f1", attrs=b_attrs),
            _ev("inst-1", "f1-3", 3, "workflow.completed", "billing", "run-f1", outcome_status="success"),
        ]
        evs2 = [
            _ev("inst-2", "f2-1", 1, "workflow.started", "billing", "run-f2", outcome_status="started"),
            _ev("inst-2", "f2-2", 2, "business.item.verified", "billing", "run-f2", attrs={**b_attrs, "operationId": "op_f2"}),
            _ev("inst-2", "f2-3", 3, "workflow.completed", "billing", "run-f2", outcome_status="success"),
        ]
        assert _ingest(client, tok_i1, "bf-1", "inst-1", evs1).status_code == 200
        assert _ingest(client, tok_i2, "bf-2", "inst-2", evs2).status_code == 200

        # Fault 1: Tamper item_count = 999
        with app.state.db.transaction() as conn:
            conn.cursor().execute(
                app.state.db.adapt_sql("UPDATE business_operation_states SET item_count = 999 WHERE operation_id = ?"), ("op_f1",)
            )
        r = client.get("/api/v1/reconciliation", headers=h).json()
        assert r["consistent"] is False and r["itemCountMismatchCount"] == 1
        # Scoped installationId reconciliation MUST detect real drift (not hardcoded 0)
        r_inst = client.get("/api/v1/reconciliation?installationId=inst-1", headers=h).json()
        assert r_inst["consistent"] is False and r_inst["itemCountMismatchCount"] == 1
        r_inst2 = client.get("/api/v1/reconciliation?installationId=inst-2", headers=h).json()
        assert r_inst2["consistent"] is True

        # Fault 2: Tamper outcome = failed, unit = billing_record, version = 99
        with app.state.db.transaction() as conn:
            conn.cursor().execute(
                app.state.db.adapt_sql(
                    "UPDATE business_operation_states SET effective_outcome = ?, business_unit = ?, measurement_version = ? WHERE operation_id = ?"
                ),
                ("failed", "billing_record", 99, "op_f1"),
            )
        r2 = client.get("/api/v1/reconciliation", headers=h).json()
        assert r2["outcomeMismatchCount"] == 1 and r2["unitMismatchCount"] == 1 and r2["versionMismatchCount"] == 1

        # Fault 3: Extra fabricated operation projection
        with app.state.db.transaction() as conn:
            conn.cursor().execute(
                app.state.db.adapt_sql(
                    "INSERT INTO business_operation_states (organization_id, installation_id, workflow_id, operation_id, run_id, "
                    "metric_id, business_unit, measurement_version, effective_outcome, certainty, item_count, attempt_count, "
                    "failure_attempt_count, first_occurred_at, last_occurred_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    "org-r1f",
                    "inst-1",
                    "billing",
                    "op_ghost",
                    "run-ghost",
                    "workbook_export",
                    "billing_workbook",
                    2,
                    "verified",
                    "confirmed",
                    1,
                    1,
                    0,
                    "2026-12-25T04:00:00Z",
                    "2026-12-25T04:00:00Z",
                    "2026-12-25T04:00:00Z",
                ),
            )
        r3 = client.get("/api/v1/reconciliation", headers=h).json()
        assert r3["extraOperationCount"] == 1

        # Fault 4: Delete single run projection
        with app.state.db.transaction() as conn:
            conn.cursor().execute(app.state.db.adapt_sql("DELETE FROM workflow_runs_v2 WHERE run_id = ?"), ("run-f2",))
        r4 = client.get("/api/v1/reconciliation", headers=h).json()
        assert r4["missingRunCount"] == 1

        # Rebuild twice -> fully consistent & idempotent
        assert client.post("/api/v1/projections/rebuild", headers=h).json()["consistent"] is True
        assert client.post("/api/v1/projections/rebuild", headers=h).json()["consistent"] is True
        r_ok = client.get("/api/v1/reconciliation", headers=h).json()
        assert r_ok["consistent"] is True and r_ok["projectionDriftCount"] == 0 and r_ok["verifiedCount"] == 2


def test_p0_503_catalog_validation_trust_boundary_and_rollback(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p503") as db_url:
        _app, client, tok_adm, _tok_adm2, tok_i1, _tok_i2, _tok_o2 = _setup(db_url)
        # Client discovery report CANNOT widen the server trusted measurement catalog
        cat_rep = client.post(
            "/api/v1/telemetry/catalog",
            json={
                "catalogRevision": "rev-99",
                "extensionVersion": "2.0.0",
                "workflows": [
                    {
                        "workflowId": "rogueCustomWf",
                        "displayName": "Rogue",
                        "categoryId": "custom",
                        "businessUnit": "rogue_unit",
                        "measurementProfile": "batch-item",
                        "source": "custom",
                    }
                ],
            },
            headers={"Authorization": f"Bearer {tok_i1}"},
        )
        assert cat_rep.status_code == 200

        # Mixed batch: 1 valid billing workbook + 4 invalid events
        events = [
            _ev("inst-1", "c-1", 1, "workflow.started", "billing", "run-c1", outcome_status="started"),
            _ev(
                "inst-1",
                "c-ok",
                2,
                "business.item.verified",
                "billing",
                "run-c1",
                item_count=1,
                attrs={
                    "operationId": "op_ok",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-1",
                "c-bad-wf",
                3,
                "business.item.verified",
                "rogueCustomWf",
                "run-c1",
                item_count=1,
                attrs={"operationId": "op_r", "metricId": "default", "businessUnit": "rogue_unit", "measurementVersion": 1},
            ),
            _ev(
                "inst-1",
                "c-bad-unit",
                4,
                "business.item.verified",
                "billing",
                "run-c1",
                item_count=1,
                attrs={
                    "operationId": "op_u",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_record",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-1",
                "c-bad-ver",
                5,
                "business.item.verified",
                "billing",
                "run-c1",
                item_count=1,
                attrs={
                    "operationId": "op_v",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 99,
                },
            ),
            _ev(
                "inst-1",
                "c-bad-cnt",
                6,
                "business.item.verified",
                "billing",
                "run-c1",
                item_count=-5,
                attrs={
                    "operationId": "op_n",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-1",
                "c-bad-flt",
                7,
                "business.item.verified",
                "billing",
                "run-c1",
                item_count=1.5,
                attrs={
                    "operationId": "op_f",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev("inst-1", "c-end", 8, "workflow.completed", "billing", "run-c1", outcome_status="success"),
        ]
        res = _ingest(client, tok_i1, "bc-1", "inst-1", events).json()
        assert "c-ok" in res["acceptedEventIds"]
        rej_ids = {r["eventId"] for r in res["rejectedEvents"]}
        assert rej_ids == {"c-bad-wf", "c-bad-unit", "c-bad-ver", "c-bad-cnt", "c-bad-flt"}
        ov = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_adm}"}).json()
        assert ov["verifiedItems"] == 1

        # Digest check & admin activate/rollback
        h = {"Authorization": f"Bearer {tok_adm}"}
        cur = client.get("/api/v1/measurement-catalog", headers=h).json()["catalog"]
        bad_cat = copy.deepcopy(cur)
        bad_cat["catalogVersion"] = "tampered"
        assert client.post("/api/v1/measurement-catalog/activate", json=bad_cat, headers=h).status_code == 400
        # Installation token cannot activate catalog
        assert (
            client.post(
                "/api/v1/measurement-catalog/activate", json=cur, headers={"Authorization": f"Bearer {tok_i1}"}
            ).status_code
            == 401
        )

        good_cat = copy.deepcopy(cur)
        good_cat["catalogVersion"] = "10.3r1-2"
        good_cat["contentDigest"] = compute_catalog_digest(good_cat)
        act = client.post("/api/v1/measurement-catalog/activate", json=good_cat, headers=h)
        assert act.status_code == 200 and act.json()["summary"]["catalogVersion"] == "10.3r1-2"
        rb = client.post("/api/v1/measurement-catalog/rollback", headers=h)
        assert rb.status_code == 200 and rb.json()["summary"]["catalogVersion"] == cur["catalogVersion"]


def test_p0_504_multi_metric_replay_and_isolated_update(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p504") as db_url:
        _, client, tok_adm, _tok_adm2, tok_i1, _tok_i2, _tok_o2 = _setup(db_url)
        evs = [
            _ev("inst-1", "m-1", 1, "workflow.started", "monthlyReport", "run-m1", outcome_status="started"),
            _ev(
                "inst-1",
                "m-2",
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
                "inst-1",
                "m-3",
                3,
                "business.item.pending",
                "monthlyReport",
                "run-m1",
                outcome_status="waiting_for_confirmation",
                item_count=2,
                attrs={
                    "operationId": "op_m1",
                    "metricId": "monthly_report_file",
                    "businessUnit": "monthly_report_file",
                    "measurementVersion": 2,
                },
                occurred_at="2026-12-25T04:00:01Z",
            ),
            _ev("inst-1", "m-4", 4, "workflow.completed", "monthlyReport", "run-m1", outcome_status="success"),
        ]
        for _ in range(10):
            assert _ingest(client, tok_i1, "bm-1", "inst-1", evs).status_code == 200
        # Late confirmation updates ONLY monthly_report_file without deleting monthly_data_task
        late = [
            _ev(
                "inst-1",
                "m-5",
                5,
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
                occurred_at="2026-12-25T04:05:00Z",
            ),
        ]
        assert _ingest(client, tok_i1, "bm-2", "inst-1", late).status_code == 200
        ov = client.get("/api/v1/metrics/overview", headers={"Authorization": f"Bearer {tok_adm}"}).json()
        by_unit = {(u["metricId"], u["businessUnit"]): u for u in ov["volumeByUnit"]}
        assert by_unit[("monthly_data_task", "monthly_report_task")]["verified"] == 5
        assert by_unit[("monthly_report_file", "monthly_report_file")]["verified"] == 2
        assert by_unit[("monthly_report_file", "monthly_report_file")]["pending"] == 0
