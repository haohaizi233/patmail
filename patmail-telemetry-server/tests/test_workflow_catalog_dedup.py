"""Regression tests for deduplicating hot-reloaded workflow catalog entries by workflow_id."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_app(db_url: str, org_id: str = "org-cat-dedup") -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id=org_id,
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": "system_admin"}
    return app, TestClient(app), hdrs


def _enroll(client: TestClient, hdrs: dict[str, str], inst_id: str) -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "OPS"}, headers=hdrs).json()
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
    )
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


def test_workflow_catalog_deduplicates_by_workflow_id_keeping_latest_version(managed_db_url: str) -> None:
    app, client, hdrs = _make_app(managed_db_url)
    auth = _enroll(client, hdrs, "inst-cat-1")

    r1 = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "rev-v1",
            "extensionVersion": "2.4.0",
            "workflows": [
                {
                    "workflowId": "qihu360Workspace",
                    "displayName": "360 专利工作台 (旧)",
                    "categoryId": "proposal-management",
                    "measurementProfile": "business-submit",
                    "businessUnit": "proposal_case",
                    "businessUnitLabel": "360新申请提案",
                    "operationType": "write",
                    "measurementVersion": 1,
                    "source": "system",
                    "status": "active",
                }
            ],
        },
        headers=auth,
    )
    assert r1.status_code == 200, r1.text

    r2 = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "rev-v2",
            "extensionVersion": "2.5.0",
            "workflows": [
                {
                    "workflowId": "qihu360Workspace",
                    "displayName": "360 专利工作台",
                    "categoryId": "proposal-management",
                    "measurementProfile": "business-submit",
                    "businessUnit": "proposal_case",
                    "businessUnitLabel": "360新申请提案",
                    "operationType": "write",
                    "measurementVersion": 2,
                    "source": "system",
                    "status": "active",
                },
                {
                    "workflowId": "hague",
                    "displayName": "海牙新申请",
                    "categoryId": "patent-application",
                    "measurementProfile": "business-submit",
                    "businessUnit": "application_case",
                    "businessUnitLabel": "海牙新申请",
                    "operationType": "write",
                    "measurementVersion": 1,
                    "source": "system",
                    "status": "active",
                },
            ],
        },
        headers=auth,
    )
    assert r2.status_code == 200, r2.text

    res = client.get("/api/v1/catalog/workflows", headers=hdrs)
    assert res.status_code == 200, res.text
    items = res.json()["items"]
    assert len(items) == 2
    q360 = [i for i in items if i["workflow_id"] == "qihu360Workspace"]
    assert len(q360) == 1
    assert q360[0]["measurement_version"] == 2
    assert q360[0]["display_name"] == "360 专利工作台"

    p10 = app.state.p10_repo if hasattr(app.state, "p10_repo") else None
    if p10 is not None:
        all_rows = p10.list_workflow_catalog("org-cat-dedup", include_all_versions=True)
        assert len(all_rows) == 3


def test_workflow_catalog_excludes_merged_legacy_aliases_by_default(managed_db_url: str) -> None:
    _app, client, hdrs = _make_app(managed_db_url, org_id="org-cat-legacy")
    auth = _enroll(client, hdrs, "inst-cat-legacy")

    r = client.post(
        "/api/v1/telemetry/catalog",
        json={
            "catalogRevision": "rev-legacy-1",
            "extensionVersion": "2.5.0",
            "workflows": [
                {
                    "workflowId": "qihu360Workspace",
                    "displayName": "360 专利工作台",
                    "categoryId": "proposal-management",
                    "measurementProfile": "business-submit",
                    "businessUnit": "proposal_case",
                    "businessUnitLabel": "360新申请提案",
                    "operationType": "write",
                    "measurementVersion": 2,
                    "source": "system",
                    "status": "active",
                },
                {
                    "workflowId": "qihu360Proposal",
                    "displayName": "360立案",
                    "categoryId": "proposal-management",
                    "measurementProfile": "business-submit",
                    "businessUnit": "proposal_case",
                    "businessUnitLabel": "已创建360提案",
                    "operationType": "write",
                    "measurementVersion": 1,
                    "source": "system",
                    "status": "active",
                },
                {
                    "workflowId": "qihu360Transfer",
                    "displayName": "360转文自动化",
                    "categoryId": "official-transfer",
                    "measurementProfile": "transfer",
                    "businessUnit": "transfer_notice",
                    "businessUnitLabel": "已提交360官文",
                    "operationType": "write",
                    "measurementVersion": 1,
                    "source": "system",
                    "status": "active",
                },
            ],
        },
        headers=auth,
    )
    assert r.status_code == 200, r.text

    default_res = client.get("/api/v1/catalog/workflows", headers=hdrs)
    assert default_res.status_code == 200, default_res.text
    default_ids = [i["workflow_id"] for i in default_res.json()["items"]]
    assert default_ids == ["qihu360Workspace"]

    legacy_res = client.get("/api/v1/catalog/workflows?includeLegacy=true", headers=hdrs)
    assert legacy_res.status_code == 200, legacy_res.text
    legacy_ids = sorted(i["workflow_id"] for i in legacy_res.json()["items"])
    assert legacy_ids == ["qihu360Proposal", "qihu360Transfer", "qihu360Workspace"]
