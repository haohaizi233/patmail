"""Phase 12.1 Enterprise Automation Intelligence Analytics API tests (dual-backend)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_client(db_url: str) -> tuple[TestClient, Any]:
    cfg = Settings(
        database_url=db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-test",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    return TestClient(app), app


def _headers(org: str = "org-test", role: str = "system_admin", dept: str | None = None) -> dict[str, str]:
    h = {"X-Admin-Key": "test-key", "X-Org-Id": org, "X-Role": role, "X-Actor-Id": f"actor-{role}"}
    if dept:
        h["X-Department-Id"] = dept
    return h


def _enroll(client: TestClient, inst_id: str, dept: str | None = None, ext_ver: str = "2.1.0") -> str:
    enr = client.post(
        "/api/v1/enrollment-tokens",
        json={"departmentId": dept, "purpose": "terminal_enroll", "expiresInHours": 24},
        headers=_headers(),
    )
    assert enr.status_code == 200, enr.text
    tok = enr.json()["enrollmentToken"]
    res = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": inst_id,
            "enrollmentToken": tok,
            "extensionVersion": ext_ver,
            "browserMajorVersion": 132,
            "compatibilityTarget": "chrome-latest",
        },
    )
    assert res.status_code == 200, res.text
    return str(res.json()["token"])


def _ingest_batch(
    client: TestClient,
    inst_id: str,
    inst_tok: str,
    batch_id: str,
    seq_start: int,
    events: list[dict[str, Any]],
    sync_trigger: str = "scheduled",
) -> None:
    payload = {
        "protocolVersion": 1,
        "batchId": batch_id,
        "installationId": inst_id,
        "firstSequence": seq_start,
        "lastSequence": seq_start + len(events) - 1,
        "syncTrigger": sync_trigger,
        "events": events,
    }
    res = client.post(
        "/api/v1/telemetry/events/batch",
        json=payload,
        headers={"Authorization": f"Bearer {inst_tok}"},
    )
    assert res.status_code == 200, res.text


def _ev(
    event_id: str,
    inst_id: str,
    seq: int,
    occurred_at: str,
    event_type: str,
    wf_id: str,
    run_id: str,
    *,
    status: str = "success",
    duration_ms: int | None = None,
    ext_ver: str = "2.1.0",
    user_id: str | None = None,
    error_code: str | None = None,
    error_cat: str | None = None,
    category_id: str = "filing",
) -> dict[str, Any]:
    out: dict[str, Any] = {"status": status}
    if duration_ms is not None:
        out["durationMs"] = duration_ms
    if error_code:
        out["errorCode"] = error_code
        out["errorCategory"] = error_cat or "NETWORK"
    ev: dict[str, Any] = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": "error" if event_type.endswith(".failed") else "info",
        "source": "extension",
        "release": {"extensionVersion": ext_ver},
        "workflow": {"workflowId": wf_id, "categoryId": category_id, "runId": run_id, "attemptId": "att-1"},
        "trace": {"traceId": f"trc-{run_id}"},
        "outcome": out,
    }
    if user_id:
        ev["actor"] = {"pseudonymousUserId": user_id}
    return ev


@pytest.mark.dual_backend
def test_fixture_c_empty_org_never_fabricates_zeros_or_savings(managed_db_url: str) -> None:
    client, _app = _make_client(managed_db_url)
    ov = client.get("/api/v1/analytics/overview?from=2026-12-01&to=2026-12-28", headers=_headers())
    assert ov.status_code == 200, ov.text
    data = ov.json()
    assert data["current"]["totalRuns"] == 0
    assert data["current"]["completedRate"] is None
    assert data["current"]["baselineWorkloadHours"] is None
    assert data["current"]["estimatedNetLaborSavedHours"] is None
    assert data["identityMode"] == "none"

    trends = client.get("/api/v1/analytics/trends?from=2026-12-01&to=2026-12-28", headers=_headers())
    assert trends.status_code == 200
    t_series = trends.json()["series"]
    assert len(t_series) == 28
    assert all(p["totalRuns"] == 0 for p in t_series)
    assert all(p["activeUsers"] is None for p in t_series)

    hm = client.get("/api/v1/analytics/activity-heatmap?from=2026-12-01&to=2026-12-28", headers=_headers())
    assert hm.status_code == 200
    assert len(hm.json()["cells"]) == 7 * 24
    assert hm.json()["maxCount"] == 0


@pytest.mark.dual_backend
def test_fixture_a_f_occurred_at_vs_received_at_and_overview_deltas(managed_db_url: str) -> None:
    client, _app = _make_client(managed_db_url)
    tok1 = _enroll(client, "inst-a1", dept="dept-ip", ext_ver="2.1.0")
    _enroll(client, "inst-a2", dept=None, ext_ver="2.0.0")

    # Fixture F: Event occurs at 09:00 Asia/Shanghai (01:00 UTC) on 2026-12-27, uploaded at current wall time
    events = [
        _ev("e1", "inst-a1", 1, "2026-12-27T01:00:00Z", "workflow.started", "hague", "run-1", status="started"),
        _ev(
            "e2", "inst-a1", 2, "2026-12-27T01:00:05Z", "workflow.completed", "hague", "run-1", status="success", duration_ms=5000
        ),
        _ev("e3", "inst-a1", 3, "2026-12-27T01:05:00Z", "workflow.started", "hague", "run-2", status="started"),
        _ev(
            "e4",
            "inst-a1",
            4,
            "2026-12-27T01:05:04Z",
            "workflow.failed",
            "hague",
            "run-2",
            status="failed",
            duration_ms=4000,
            error_code="TIMEOUT",
            error_cat="TIMEOUT",
        ),
        _ev("e5", "inst-a1", 5, "2026-12-27T01:10:00Z", "workflow.started", "hague", "run-3", status="started"),
        _ev(
            "e6",
            "inst-a1",
            6,
            "2026-12-27T01:10:03Z",
            "workflow.partially_completed",
            "hague",
            "run-3",
            status="partial_success",
            duration_ms=3000,
        ),
    ]
    _ingest_batch(client, "inst-a1", tok1, "batch-f1", 1, events, sync_trigger="scheduled")

    ov = client.get("/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27&comparison=previous_period", headers=_headers())
    assert ov.status_code == 200, ov.text
    d = ov.json()
    assert d["current"]["totalRuns"] == 3
    assert d["current"]["workflowCompletedCount"] == 1
    assert d["current"]["workflowFailedCount"] == 1
    assert d["current"]["workflowPartialCount"] == 1
    assert d["identityMode"] == "terminal_only"
    assert d["current"]["activeTerminals"] == 1
    assert d["deltas"]["totalRuns"]["status"] == "new"
    assert d["deltas"]["totalRuns"]["relativePct"] is None

    # Activity heatmap must bucket at 09:00 CST (hour=9), NOT upload time
    hm = client.get("/api/v1/analytics/activity-heatmap?from=2026-12-27&to=2026-12-27", headers=_headers())
    assert hm.status_code == 200
    nine_am_cells = [c for c in hm.json()["cells"] if c["hour"] == 9]
    assert sum(c["count"] for c in nine_am_cells) == 3

    # Hourly trend strictly uses occurred_at; on 2026-12-27 alone uploadSeries is empty if uploaded another day
    tr_day = client.get("/api/v1/analytics/trends?from=2026-12-27&to=2026-12-27&granularity=hour", headers=_headers())
    assert tr_day.status_code == 200
    td = tr_day.json()
    assert td["timeAxis"] == "occurred_at"
    assert td["uploadTimeAxis"] == "received_at"
    assert td["series"][0]["bucket"] == "2026-12-27T09:00"
    assert td["series"][0]["totalRuns"] == 3

    # Wide range including today captures uploadSeries strictly by received_at
    today_iso = datetime.now(UTC).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
    wide_from = min("2026-12-27", today_iso)
    wide_to = max("2026-12-27", today_iso)
    tr_wide = client.get(f"/api/v1/analytics/trends?from={wide_from}&to={wide_to}&granularity=day", headers=_headers())
    assert tr_wide.status_code == 200
    assert len(tr_wide.json()["uploadSeries"]) == 1
    assert tr_wide.json()["uploadSeries"][0]["receivedEvents"] == 6

    # Single version comparison flags singleVersionOnly cleanly
    vc = client.get("/api/v1/analytics/versions?from=2026-12-27&to=2026-12-27", headers=_headers())
    assert vc.status_code == 200
    assert vc.json()["singleVersionOnly"] is True

    # Department analytics marks unassigned terminals explicitly
    dep = client.get("/api/v1/analytics/departments?from=2026-12-27&to=2026-12-27", headers=_headers())
    assert dep.status_code == 200
    dep_items = {x["departmentId"]: x for x in dep.json()["items"]}
    assert "dept-ip" in dep_items
    assert "unassigned" in dep_items
    assert dep_items["unassigned"]["displayName"] == "未分配部门"
    assert dep.json()["summary"]["unassignedTerminals"] == 1

    # Installation detail returns queueEvidenceNote & batches
    inst_det = client.get("/api/v1/installations/inst-a1", headers=_headers())
    assert inst_det.status_code == 200
    assert inst_det.json()["queueEvidenceNote"]
    assert len(inst_det.json()["recentBatches"]) == 1


@pytest.mark.dual_backend
def test_baseline_lifecycle_and_rbac_and_param_validation(managed_db_url: str) -> None:
    client, _app = _make_client(managed_db_url)

    # Reject snake_case and invalid enums/dates
    bad_snake = client.get("/api/v1/analytics/overview?workflow_id=hague", headers=_headers())
    assert bad_snake.status_code == 400
    bad_comp = client.get("/api/v1/analytics/overview?comparison=bogus", headers=_headers())
    assert bad_comp.status_code == 400
    bad_gran = client.get("/api/v1/analytics/trends?granularity=century", headers=_headers())
    assert bad_gran.status_code == 400

    # RBAC: department_manager cannot access developer diagnostics or version analytics
    forb_ver = client.get("/api/v1/analytics/versions", headers=_headers(role="department_manager", dept="dept-1"))
    assert forb_ver.status_code == 403
    forb_err = client.get("/api/v1/analytics/errors", headers=_headers(role="enterprise_manager"))
    assert forb_err.status_code == 403

    # Create draft baseline -> approve -> reject silent overwrite of approved value
    bl = client.post(
        "/api/v1/baselines",
        json={
            "workflowId": "hague",
            "businessUnit": "hague_draft",
            "baselineSecondsPerUnit": 180,
            "sampleSize": 25,
            "effectiveFrom": "2026-12-01",
            "reviewStatus": "draft",
        },
        headers=_headers(),
    )
    assert bl.status_code == 200, bl.text
    bl_json = bl.json()
    bl_id = bl_json.get("baselineId") or bl_json["baseline_id"]

    app_res = client.patch(
        f"/api/v1/baselines/{bl_id}",
        json={"reviewStatus": "approved"},
        headers=_headers(),
    )
    assert app_res.status_code == 200
    assert app_res.json()["review_status"] == "approved"

    overwrite_res = client.patch(
        f"/api/v1/baselines/{bl_id}",
        json={"baselineSecondsPerUnit": 999},
        headers=_headers(),
    )
    assert overwrite_res.status_code == 400

    dep_res = client.patch(
        f"/api/v1/baselines/{bl_id}",
        json={"reviewStatus": "deprecated"},
        headers=_headers(),
    )
    assert dep_res.status_code == 200
    assert dep_res.json()["review_status"] == "deprecated"


@pytest.mark.dual_backend
def test_synthetic_22nd_workflow_auto_appears_in_analytics(managed_db_url: str) -> None:
    client, _app = _make_client(managed_db_url)
    tok = _enroll(client, "inst-syn-22", dept="dept-syn")
    cat_res = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "rev-syn-22",
            "workflows": [
                {
                    "workflowId": "synthetic-workflow-22",
                    "measurementVersion": 1,
                    "displayName": "合成测试第22工作流",
                    "categoryId": "synthetic",
                    "measurementProfile": "default",
                    "businessUnit": "syn_unit",
                    "businessUnitLabel": "合成项",
                    "operationType": "check",
                    "source": "custom",
                    "status": "active",
                }
            ],
        },
        headers={"Authorization": f"Bearer {tok}"},
    )
    assert cat_res.status_code == 200, cat_res.text

    rk = client.get("/api/v1/analytics/workflow-ranking?includeUnused=true", headers=_headers())
    assert rk.status_code == 200
    found = [x for x in rk.json()["items"] if x["workflowId"] == "synthetic-workflow-22"]
    assert len(found) == 1
    assert found[0]["displayName"] == "合成测试第22工作流"
    assert found[0]["status"] == "registered_unused"

    det = client.get("/api/v1/analytics/workflows/synthetic-workflow-22", headers=_headers())
    assert det.status_code == 200
    assert det.json()["workflow"]["displayName"] == "合成测试第22工作流"


@pytest.mark.dual_backend
def test_cr_regressions_baseline_notes_error_runs_and_trend_zero_fill(managed_db_url: str) -> None:
    client, _app = _make_client(managed_db_url)
    tok = _enroll(client, "inst-cr-1", dept="dept-cr", ext_ver="2.1.0")

    # CR #1 & #8: POST /api/v1/baselines accepts notes & sourceDescription; invalid PATCH returns 422
    bl = client.post(
        "/api/v1/baselines",
        json={
            "workflowId": "hague",
            "businessUnit": "hague_draft",
            "baselineSecondsPerUnit": 150,
            "sampleSize": 20,
            "effectiveFrom": "2026-12-01",
            "reviewStatus": "draft",
            "notes": "CR regression note",
            "sourceDescription": "manual stopwatch",
        },
        headers=_headers(),
    )
    assert bl.status_code == 200, bl.text
    bl_id = bl.json()["baselineId"]
    assert bl.json()["notes"] == "CR regression note"
    assert bl.json()["sourceDescription"] == "manual stopwatch"

    bad_patch = client.patch(
        f"/api/v1/baselines/{bl_id}",
        json={"baselineSecondsPerUnit": -10},
        headers=_headers(),
    )
    assert bad_patch.status_code == 422

    # CR #2: 2 error events inside 1 run -> totalErrorEvents == 2, affectedRuns == 1 (never conflated!)
    # CR #6: Events only on 2026-12-20 in a 3-day range 2026-12-20..2026-12-22 -> zero-fill emits 3 daily buckets
    events = [
        _ev("cr-e1", "inst-cr-1", 1, "2026-12-20T01:00:00Z", "workflow.started", "hague", "cr-run-1", status="started"),
        _ev(
            "cr-e2",
            "inst-cr-1",
            2,
            "2026-12-20T01:00:01Z",
            "step.failed",
            "hague",
            "cr-run-1",
            status="failed",
            error_code="TIMEOUT",
            error_cat="TIMEOUT",
        ),
        _ev(
            "cr-e3",
            "inst-cr-1",
            3,
            "2026-12-20T01:00:03Z",
            "workflow.failed",
            "hague",
            "cr-run-1",
            status="failed",
            duration_ms=3000,
            error_code="TIMEOUT",
            error_cat="TIMEOUT",
        ),
    ]
    _ingest_batch(client, "inst-cr-1", tok, "batch-cr-1", 1, events)

    err_an = client.get("/api/v1/analytics/errors?from=2026-12-20&to=2026-12-22", headers=_headers())
    assert err_an.status_code == 200
    err_sum = err_an.json()["summary"]
    assert err_sum["totalErrorEvents"] == 2
    assert err_sum["affectedRuns"] == 1
    assert err_sum["affectedTerminals"] == 1

    tr = client.get("/api/v1/analytics/trends?from=2026-12-20&to=2026-12-22&granularity=day", headers=_headers())
    assert tr.status_code == 200
    series = tr.json()["series"]
    assert [p["bucket"] for p in series] == ["2026-12-20", "2026-12-21", "2026-12-22"]
    assert series[0]["totalRuns"] == 1
    assert series[1]["totalRuns"] == 0
    assert series[2]["totalRuns"] == 0

    # CR #5: Version comparison populates compatibilityTargets & distinct errorFingerprintCount
    vc = client.get("/api/v1/analytics/versions?from=2026-12-20&to=2026-12-22", headers=_headers())
    assert vc.status_code == 200
    vc_data = vc.json()
    assert "chrome-latest" in vc_data["availableTargets"]
    assert vc_data["versions"][0]["compatibilityTargets"] == ["chrome-latest"]
    assert vc_data["versions"][0]["errorFingerprintCount"] == 1


@pytest.mark.dual_backend
def test_p1_drilldown_filter_parity_rbac_and_strict_query_validation(managed_db_url: str) -> None:
    """Acceptance regression test for 1->1, 2->2, 3->3 drilldown parity, RBAC, and strict query params."""
    client, _app = _make_client(managed_db_url)
    t_ip_1 = _enroll(client, "inst-dd-ip-1", dept="dept-ip")
    t_ip_2 = _enroll(client, "inst-dd-ip-2", dept="dept-ip")
    t_ops = _enroll(client, "inst-dd-ops", dept="dept-ops")
    t_un = _enroll(client, "inst-dd-un", dept=None)

    _ingest_batch(
        client,
        "inst-dd-ip-1",
        t_ip_1,
        "b-dd-1",
        1,
        [
            _ev(
                "dd-e1",
                "inst-dd-ip-1",
                1,
                "2026-12-27T01:30:00Z",  # 2026-12-27 09:30 Asia/Shanghai (Sunday, weekday=6, hour=9)
                "workflow.started",
                "hague",
                "run-dd-1",
                status="started",
                category_id="cat-ip",
            ),
            _ev(
                "dd-e2",
                "inst-dd-ip-1",
                2,
                "2026-12-27T01:30:05Z",
                "workflow.completed",
                "hague",
                "run-dd-1",
                status="success",
                duration_ms=5000,
                category_id="cat-ip",
            ),
        ],
    )
    _ingest_batch(
        client,
        "inst-dd-ip-2",
        t_ip_2,
        "b-dd-2",
        1,
        [
            _ev(
                "dd-e3",
                "inst-dd-ip-2",
                1,
                "2026-12-26T06:15:00Z",  # 2026-12-26 14:15 Asia/Shanghai (Saturday, weekday=5, hour=14)
                "workflow.started",
                "hague",
                "run-dd-2",
                status="started",
                category_id="cat-ip",
            ),
            _ev(
                "dd-e4",
                "inst-dd-ip-2",
                2,
                "2026-12-26T06:15:08Z",
                "workflow.completed",
                "hague",
                "run-dd-2",
                status="success",
                duration_ms=8000,
                category_id="cat-ip",
            ),
        ],
    )
    _ingest_batch(
        client,
        "inst-dd-ops",
        t_ops,
        "b-dd-3",
        1,
        [
            _ev(
                "dd-e5",
                "inst-dd-ops",
                1,
                "2026-12-27T02:00:00Z",  # 2026-12-27 10:00 Asia/Shanghai (Sunday, weekday=6, hour=10)
                "workflow.started",
                "other",
                "run-dd-3",
                status="started",
                category_id="cat-ops",
            ),
            _ev(
                "dd-e6",
                "inst-dd-ops",
                2,
                "2026-12-27T02:00:03Z",
                "workflow.completed",
                "other",
                "run-dd-3",
                status="success",
                duration_ms=3000,
                category_id="cat-ops",
            ),
        ],
    )
    _ingest_batch(
        client,
        "inst-dd-un",
        t_un,
        "b-dd-4",
        1,
        [
            _ev(
                "dd-e7",
                "inst-dd-un",
                1,
                "2026-12-27T03:00:00Z",  # 2026-12-27 11:00 Asia/Shanghai (Sunday, weekday=6, hour=11)
                "workflow.started",
                "other",
                "run-dd-un",
                status="started",
                category_id="cat-ops",
            ),
            _ev(
                "dd-e8",
                "inst-dd-un",
                2,
                "2026-12-27T03:00:02Z",
                "workflow.completed",
                "other",
                "run-dd-un",
                status="success",
                duration_ms=2000,
                category_id="cat-ops",
            ),
        ],
    )

    # 1 -> 1 exact match (date + workflow + department)
    ov1 = client.get(
        "/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27&workflowId=hague&departmentId=dept-ip",
        headers=_headers(),
    )
    assert ov1.status_code == 200
    assert ov1.json()["current"]["totalRuns"] == 1
    r1 = client.get(
        "/api/v1/workflow-runs?from=2026-12-27&to=2026-12-27&workflowId=hague&departmentId=dept-ip&runGroup=counted",
        headers=_headers(),
    )
    assert r1.status_code == 200
    assert r1.json()["total"] == 1
    assert [i["run_id"] for i in r1.json()["items"]] == ["run-dd-1"]

    # 2 -> 2 department scope
    r2 = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&departmentId=dept-ip&runGroup=counted",
        headers=_headers(),
    )
    assert r2.status_code == 200
    assert r2.json()["total"] == 2

    # 4 -> 4 full org (including unassigned)
    r_all = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&runGroup=counted",
        headers=_headers(),
    )
    assert r_all.status_code == 200
    assert r_all.json()["total"] == 4

    # category filter
    r_cat = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&category=cat-ip&runGroup=counted",
        headers=_headers(),
    )
    assert r_cat.status_code == 200
    assert r_cat.json()["total"] == 2

    # unassigned department filter
    r_un = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&departmentId=unassigned&runGroup=counted",
        headers=_headers(),
    )
    assert r_un.status_code == 200
    assert r_un.json()["total"] == 1
    assert [i["run_id"] for i in r_un.json()["items"]] == ["run-dd-un"]

    # heatmap cell (Sunday 09:00 Asia/Shanghai) drilldown matches 1
    hm = client.get("/api/v1/analytics/activity-heatmap?from=2026-12-26&to=2026-12-27", headers=_headers())
    assert hm.status_code == 200
    sun9 = [c for c in hm.json()["cells"] if c["weekday"] == 6 and c["hour"] == 9]
    assert sun9 and sun9[0]["count"] == 1
    r_hm = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&weekday=6&hour=9&timezone=Asia/Shanghai&runGroup=counted",
        headers=_headers(),
    )
    assert r_hm.status_code == 200
    assert r_hm.json()["total"] == 1
    assert [i["run_id"] for i in r_hm.json()["items"]] == ["run-dd-1"]

    # Non-day trend bucket bounds (hour, week, month) drilldown parity
    for gran in ("hour", "week", "month"):
        tr_res = client.get(
            f"/api/v1/analytics/trends?from=2026-12-26&to=2026-12-27&granularity={gran}",
            headers=_headers(),
        )
        assert tr_res.status_code == 200, tr_res.text
        pts = tr_res.json()["series"]
        assert len(pts) >= 1
        for pt in pts:
            assert pt.get("bucketStart") and pt.get("bucketEnd")
            assert pt.get("drilldownFrom") and pt.get("drilldownTo")
            rr = client.get(
                f"/api/v1/workflow-runs?from={pt['drilldownFrom']}&to={pt['drilldownTo']}&runGroup=counted",
                headers=_headers(),
            )
            assert rr.status_code == 200, rr.text
            assert rr.json()["total"] == pt["totalRuns"], f"gran={gran} pt={pt} got={rr.json()['total']}"

    # Strict query parameter rejection (unsupported param, invalid runGroup, invalid weekday/hour)
    bad_param = client.get("/api/v1/workflow-runs?unknownFilter=1", headers=_headers())
    assert bad_param.status_code == 400
    assert bad_param.json()["detail"]["errorCode"] == "UNSUPPORTED_QUERY_PARAM"

    bad_ov = client.get("/api/v1/analytics/overview?unknownFilter=1", headers=_headers())
    assert bad_ov.status_code == 400
    assert bad_ov.json()["detail"]["errorCode"] == "UNSUPPORTED_QUERY_PARAM"

    bad_grp = client.get("/api/v1/workflow-runs?runGroup=bogus", headers=_headers())
    assert bad_grp.status_code == 400
    assert bad_grp.json()["detail"]["errorCode"] == "INVALID_RUN_GROUP"

    bad_wd = client.get("/api/v1/workflow-runs?weekday=7", headers=_headers())
    assert bad_wd.status_code == 400
    assert bad_wd.json()["detail"]["errorCode"] == "INVALID_TIME_FILTER"

    bad_hr = client.get("/api/v1/workflow-runs?hour=24", headers=_headers())
    assert bad_hr.status_code == 400
    assert bad_hr.json()["detail"]["errorCode"] == "INVALID_TIME_FILTER"

    # RBAC: enterprise_manager cannot access runs or errors; department_manager scoped to dept-ip on overview
    em_runs = client.get("/api/v1/workflow-runs", headers=_headers(role="enterprise_manager"))
    assert em_runs.status_code == 403
    assert "run-dd-" not in em_runs.text
    assert "inst-dd-" not in em_runs.text

    em_errs = client.get("/api/v1/analytics/errors", headers=_headers(role="enterprise_manager"))
    assert em_errs.status_code == 403

    dm_ip_runs = client.get(
        "/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&departmentId=dept-ip&runGroup=counted",
        headers=_headers(role="department_manager", dept="dept-ip"),
    )
    assert dm_ip_runs.status_code == 403

    dm_ip_own = client.get(
        "/api/v1/analytics/overview?from=2026-12-26&to=2026-12-27&departmentId=dept-ip",
        headers=_headers(role="department_manager", dept="dept-ip"),
    )
    assert dm_ip_own.status_code == 200
    assert dm_ip_own.json()["current"]["totalRuns"] == 2

    dm_ip_cross = client.get(
        "/api/v1/analytics/overview?from=2026-12-26&to=2026-12-27&departmentId=dept-ops",
        headers=_headers(role="department_manager", dept="dept-ip"),
    )
    assert dm_ip_cross.status_code == 200
    assert dm_ip_cross.json()["current"]["totalRuns"] == 0
