"""Phase 12.2 dynamic workflow auto-discovery tests (22nd, 50th, and 100th workflows)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def test_dynamic_22nd_50th_100th_workflows_auto_adapt_without_code_changes(tmp_path: Path) -> None:
    cfg = Settings(
        database_url=f"sqlite:///{tmp_path / 'dyn.db'}",
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-dyn",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-dyn", "X-Role": "system_admin"}

    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-dyn"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-dyn-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.2.0"},
    ).json()
    inst_hdrs = {"Authorization": f"Bearer {inst['token']}"}

    synthetic_ids = ["synthetic_wf_022", "synthetic_wf_050", "synthetic_wf_100"]
    # Register via dynamic workflow catalog API
    cat_res = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "rev-dyn-100",
            "extensionVersion": "2.2.0",
            "workflows": [
                {
                    "workflowId": wid,
                    "displayName": f"合成工作流 {wid}",
                    "categoryId": "synthetic",
                    "businessUnit": "dyn_item",
                    "businessUnitLabel": "动态件",
                    "measurementVersion": 1,
                }
                for wid in synthetic_ids
            ],
        },
        headers=inst_hdrs,
    )
    assert cat_res.status_code == 200

    # Upload real start+complete events for each synthetic workflow
    events = []
    seq = 1
    for idx, wid in enumerate(synthetic_ids):
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-dyn-{idx}-s",
                "installationId": "inst-dyn-1",
                "sequence": seq,
                "occurredAt": "2026-12-27T02:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": wid, "categoryId": "synthetic", "runId": f"run-dyn-{idx}"},
                "trace": {"traceId": f"trc-dyn-{idx}"},
                "outcome": {"status": "started"},
            }
        )
        seq += 1
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-dyn-{idx}-c",
                "installationId": "inst-dyn-1",
                "sequence": seq,
                "occurredAt": "2026-12-27T02:00:04Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": wid, "categoryId": "synthetic", "runId": f"run-dyn-{idx}"},
                "trace": {"traceId": f"trc-dyn-{idx}"},
                "outcome": {"status": "success", "durationMs": 4000},
            }
        )
        seq += 1
    b_res = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-dyn-1",
            "installationId": "inst-dyn-1",
            "firstSequence": 1,
            "lastSequence": seq - 1,
            "events": events,
        },
        headers=inst_hdrs,
    )
    assert b_res.status_code == 200

    # Verify automatic discovery across catalog, ranking, trends, heatmap, versions, data quality
    ranking = client.get("/api/v1/analytics/workflow-ranking?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    rank_ids = {i["workflowId"] for i in ranking["items"]}
    for wid in synthetic_ids:
        assert wid in rank_ids, f"{wid} missing from workflow-ranking"

    trends = client.get("/api/v1/analytics/trends?from=2026-12-27&to=2026-12-27&workflowId=synthetic_wf_100", headers=hdrs).json()
    assert sum(s["totalRuns"] or 0 for s in trends["series"]) == 1

    hm = client.get(
        "/api/v1/analytics/activity-heatmap?from=2026-12-27&to=2026-12-27&workflowId=synthetic_wf_050", headers=hdrs
    ).json()
    assert hm["totalRuns"] == 1

    vers = client.get("/api/v1/analytics/versions?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    assert {m["workflowId"] for m in vers["workflowMatrix"]} >= set(synthetic_ids)
