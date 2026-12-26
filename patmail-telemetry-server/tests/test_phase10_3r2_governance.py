"""Phase 10.3-R2 comprehensive dual-backend tests (SQLite & PostgreSQL 16/18):
- R601: measurement eligibility, incomplete/legacy/unavailable isolation, rebuild safety
- R602: independent workflow lifecycle reconciliation & fault injection (R602-T01..T15)
- R603: unified ReconciliationScope, version filter, cross-day closure, multi-tenant isolation
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str, org_id: str = "org-r2g"):
    app = create_app(make_test_settings(db_url, org_id))
    client = TestClient(app)
    app.state.repo.create_admin_user("adm", "StrongPassR2G!", org_id, [], ["system_admin"])
    tok_adm = client.post("/api/v1/auth/login", json={"username": "adm", "password": "StrongPassR2G!"}).json()["token"]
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
    return app, client, tok_adm, tok_i1, tok_i2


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
    ext_ver: str = "2.0.0",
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
        "release": {"extensionVersion": ext_ver},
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


def test_r601_eligibility_matrix_and_rebuild_isolation(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r601g") as db_url:
        _app, client, tok_adm, tok_i1, _tok_i2 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        events = [
            _ev("inst-1", "e1", 1, "workflow.started", "billing", "run-m1", outcome_status="started"),
            # Valid workbook_export count=1
            _ev(
                "inst-1",
                "e-ok",
                2,
                "business.item.verified",
                "billing",
                "run-m1",
                item_count=1,
                attrs={
                    "operationId": "op-ok",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            # Valid metricId missing businessUnit -> normalized via catalog
            _ev(
                "inst-1",
                "e-norm",
                3,
                "business.item.verified",
                "billing",
                "run-m1",
                item_count=1,
                attrs={"operationId": "op-norm", "metricId": "workbook_export", "measurementVersion": 2},
            ),
            # Rejected: full contract count=999
            _ev(
                "inst-1",
                "e-rej-999",
                4,
                "business.item.verified",
                "billing",
                "run-m1",
                item_count=999,
                attrs={
                    "operationId": "op-999",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            # Incomplete contract (missing metricId, has v2 & count=999) + client spoofing old extensionVersion
            _ev(
                "inst-1",
                "e-incomp",
                5,
                "business.item.verified",
                "billing",
                "run-m1",
                item_count=999,
                ext_ver="1.0.0",
                attrs={"operationId": "op-inc", "businessUnit": "billing_workbook", "measurementVersion": 2},
            ),
            # Completely unclassified legacy event count=999
            _ev(
                "inst-1",
                "e-uncls",
                6,
                "business.item.verified",
                "billing",
                "run-m1",
                item_count=999,
                attrs={"operationId": "op-unc"},
            ),
            _ev("inst-1", "e-end", 7, "workflow.completed", "billing", "run-m1", outcome_status="success"),
        ]
        res = _ingest(client, tok_i1, "b-r601g", "inst-1", events).json()
        assert "e-ok" in res["acceptedEventIds"]
        assert "e-norm" in res["acceptedEventIds"]
        assert any(r["eventId"] == "e-rej-999" for r in res["rejectedEvents"])

        ov = client.get("/api/v1/metrics/overview", headers=h).json()
        assert ov["verifiedItems"] == 2
        assert ov["incompleteContractEventCount"] == 1
        assert ov["unclassifiedEventCount"] == 1

        # Rebuild must NOT pull incomplete or unclassified events into official metrics.
        rb = client.post("/api/v1/projections/rebuild", headers=h).json()
        assert rb["consistent"] is True
        ov2 = client.get("/api/v1/metrics/overview", headers=h).json()
        assert ov2["verifiedItems"] == 2
        rec = client.get("/api/v1/reconciliation", headers=h).json()
        assert rec["consistent"] is True
        assert rec["verifiedCount"] == 2
        assert rec["incompleteContractEvents"] == 1
        assert rec["unclassifiedLegacyEvents"] == 1


def test_r601_catalog_unavailable_preserves_raw_event_safely(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r601unavail") as db_url:
        app, client, tok_adm, tok_i1, _tok_i2 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        active_snap = app.state.catalog_service.acquire_active_snapshot()
        orig_current = active_snap.catalog._current
        try:
            active_snap.catalog._current = None
            events = [
                _ev("inst-1", "u1", 1, "workflow.started", "billing", "run-u1", outcome_status="started"),
                _ev(
                    "inst-1",
                    "u2",
                    2,
                    "business.item.verified",
                    "billing",
                    "run-u1",
                    item_count=1,
                    attrs={
                        "operationId": "op-u1",
                        "metricId": "workbook_export",
                        "businessUnit": "billing_workbook",
                        "measurementVersion": 2,
                    },
                ),
                _ev("inst-1", "u3", 3, "workflow.completed", "billing", "run-u1", outcome_status="success"),
            ]
            res = _ingest(client, tok_i1, "b-u1", "inst-1", events).json()
            assert "u2" in res["acceptedEventIds"]
        finally:
            active_snap.catalog._current = orig_current

        ov = client.get("/api/v1/metrics/overview", headers=h).json()
        assert ov["verifiedItems"] == 0
        assert ov["unavailableContractEventCount"] == 1

        # R601-T12: Once catalog recovers, reclassify promotes the valid event idempotently without double counting.
        dry = client.post("/api/v1/measurements/reclassify?dryRun=true", headers=h).json()
        assert dry["promoted"] == 1
        assert client.get("/api/v1/metrics/overview", headers=h).json()["verifiedItems"] == 0

        applied1 = client.post("/api/v1/measurements/reclassify", headers=h).json()
        assert applied1["promoted"] == 1
        applied2 = client.post("/api/v1/measurements/reclassify", headers=h).json()
        assert applied2["promoted"] == 0
        ov_after = client.get("/api/v1/metrics/overview", headers=h).json()
        assert ov_after["verifiedItems"] == 1
        assert ov_after["unavailableContractEventCount"] == 0
        assert client.get("/api/v1/reconciliation", headers=h).json()["consistent"] is True


def test_r602_run_lifecycle_fault_injection_matrix(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r602g") as db_url:
        app, client, tok_adm, tok_i1, tok_i2 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        # inst-1: out-of-order terminal BEFORE start -> still reduces to success!
        evs1 = [
            _ev(
                "inst-1",
                "l1-end",
                2,
                "workflow.completed",
                "billing",
                "run-shared",
                outcome_status="success",
                occurred_at="2026-12-25T04:00:10Z",
            ),
            _ev(
                "inst-1",
                "l1-start",
                1,
                "workflow.started",
                "billing",
                "run-shared",
                outcome_status="started",
                occurred_at="2026-12-25T04:00:01Z",
            ),
        ]
        # inst-2: same runId, status=partial_success
        evs2 = [
            _ev(
                "inst-2",
                "l2-start",
                1,
                "workflow.started",
                "hague",
                "run-shared",
                outcome_status="started",
                occurred_at="2026-12-25T04:00:01Z",
            ),
            _ev(
                "inst-2",
                "l2-end",
                2,
                "workflow.partially_completed",
                "hague",
                "run-shared",
                outcome_status="partial_success",
                occurred_at="2026-12-25T04:00:09Z",
            ),
        ]
        assert _ingest(client, tok_i1, "bl-1", "inst-1", evs1).status_code == 200
        assert _ingest(client, tok_i2, "bl-2", "inst-2", evs2).status_code == 200
        assert client.get("/api/v1/reconciliation", headers=h).json()["consistent"] is True

        def tamper(sql: str, params: tuple, expected_code: str) -> None:
            with app.state.db.transaction() as conn:
                conn.cursor().execute(app.state.db.adapt_sql(sql), params)
            r = client.get("/api/v1/reconciliation", headers=h).json()
            assert r["consistent"] is False
            codes = {d["code"] for d in r["diagnostics"]}
            assert expected_code in codes, f"expected {expected_code}, got {codes}"
            # Restore via rebuild
            assert client.post("/api/v1/projections/rebuild", headers=h).json()["consistent"] is True

        tamper(
            "UPDATE workflow_runs_v2 SET status = ? WHERE installation_id = ? AND run_id = ?",
            ("failed", "inst-1", "run-shared"),
            "RUN_STATUS_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET status = ? WHERE installation_id = ? AND run_id = ?",
            ("success", "inst-2", "run-shared"),
            "RUN_STATUS_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET completeness_status = ? WHERE installation_id = ? AND run_id = ?",
            ("missing_terminal", "inst-1", "run-shared"),
            "RUN_COMPLETENESS_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET workflow_id = ? WHERE installation_id = ? AND run_id = ?",
            ("hague", "inst-1", "run-shared"),
            "RUN_WORKFLOW_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET started_at = ? WHERE installation_id = ? AND run_id = ?",
            ("2020-01-01T00:00:00Z", "inst-1", "run-shared"),
            "RUN_START_TIME_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET completed_at = ? WHERE installation_id = ? AND run_id = ?",
            ("2020-01-01T00:05:00Z", "inst-1", "run-shared"),
            "RUN_COMPLETION_TIME_MISMATCH",
        )
        tamper(
            "UPDATE workflow_runs_v2 SET error_count = ? WHERE installation_id = ? AND run_id = ?",
            (9, "inst-1", "run-shared"),
            "RUN_ERROR_COUNT_MISMATCH",
        )
        # Rebuild twice -> idempotent
        assert client.post("/api/v1/projections/rebuild", headers=h).json()["consistent"] is True
        assert client.post("/api/v1/projections/rebuild", headers=h).json()["consistent"] is True


def test_r603_cross_day_run_and_scope_filters(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "r603g") as db_url:
        _app, client, tok_adm, tok_i1, _tok_i2 = _setup(db_url)
        h = {"Authorization": f"Bearer {tok_adm}"}
        # Starts 12/24 23:58, completes 12/25 00:03
        evs = [
            _ev(
                "inst-1",
                "cd-1",
                1,
                "workflow.started",
                "billing",
                "run-cd",
                outcome_status="started",
                occurred_at="2026-12-24T23:58:00Z",
            ),
            _ev(
                "inst-1",
                "cd-2",
                2,
                "business.item.verified",
                "billing",
                "run-cd",
                item_count=1,
                occurred_at="2026-12-25T00:03:00Z",
                attrs={
                    "operationId": "op-cd",
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            ),
            _ev(
                "inst-1",
                "cd-3",
                3,
                "workflow.completed",
                "billing",
                "run-cd",
                outcome_status="success",
                occurred_at="2026-12-25T00:03:05Z",
            ),
        ]
        assert _ingest(client, tok_i1, "b-cd", "inst-1", evs).status_code == 200

        # Filtering by 12/24 must pull the 12/25 completion event via entity-first closure (NOT missing_terminal!)
        rec_day1 = client.get("/api/v1/reconciliation?from=2026-12-24T00:00:00Z&to=2026-12-24T23:59:59Z", headers=h).json()
        assert rec_day1["consistent"] is True
        assert rec_day1["missingTerminalRuns"] == 0

        # Version & metricId scope filtering
        rec_v1 = client.get("/api/v1/reconciliation?measurementVersion=1", headers=h).json()
        assert rec_v1["consistent"] is True and rec_v1["expectedOperationCount"] == 0 and rec_v1["actualOperationCount"] == 0
        rec_v2 = client.get("/api/v1/reconciliation?measurementVersion=2&metricId=workbook_export", headers=h).json()
        assert rec_v2["consistent"] is True and rec_v2["expectedOperationCount"] == 1 and rec_v2["actualOperationCount"] == 1
