"""Phase 12.5 Identity Concurrency, Conflicts, Dept History & RBAC tests (T13, T14, T20, T25, T26, T45, T47, T48)."""

from __future__ import annotations

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app


def _make_app(db_url: str, org_id: str = "org-id-125") -> tuple[Any, TestClient, dict[str, str]]:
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


def _enroll(client: TestClient, hdrs: dict[str, str], inst_id: str, dept: str = "OPS") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=hdrs).json()
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
    )
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


def _sub_key(org_id: str, src: str, tag: str) -> str:
    return f"sub_v1_{hashlib.sha256(f'v1:{org_id}:{src}:{tag}'.encode()).hexdigest()}"


@pytest.mark.dual_backend
def test_t25_concurrent_first_bind_same_account_3_devices(managed_db_url: str) -> None:
    app, client, hdrs = _make_app(managed_db_url)
    auths = [_enroll(client, hdrs, f"d-conc-{i}") for i in range(3)]
    skey = _sub_key("org-id-125", "large", "shared-guid")
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    def _bind(i: int) -> int:
        r = client.post(
            "/api/v1/telemetry/identity/observations",
            json={
                "observations": [
                    {
                        "schemaVersion": 1,
                        "observationId": f"obs-conc-{i}",
                        "sourceSystemId": "large",
                        "subjectRef": f"ref-conc-{i}",
                        "sourceSubjectKey": skey,
                        "bindingVersion": 1,
                        "observedAt": now,
                    }
                ]
            },
            headers=auths[i],
        )
        return r.status_code

    with ThreadPoolExecutor(max_workers=3) as pool:
        codes = list(pool.map(_bind, range(3)))
    assert codes == [200, 200, 200]

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) AS cnt FROM telemetry_accounts WHERE organization_id = 'org-id-125'")
        assert int(cur.fetchone()["cnt"]) == 1
        cur.execute("SELECT COUNT(*) AS cnt FROM account_installations WHERE organization_id = 'org-id-125'")
        assert int(cur.fetchone()["cnt"]) == 3


@pytest.mark.dual_backend
def test_t26_observation_idempotency_conflict_and_rebind_denied(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    auth = _enroll(client, hdrs, "d-t26")
    now = "2026-12-28T01:00:00Z"
    obs = {
        "schemaVersion": 1,
        "observationId": "obs-t26-1",
        "sourceSystemId": "large",
        "subjectRef": "ref-t26-A",
        "sourceSubjectKey": _sub_key("org-id-125", "large", "guid-A"),
        "bindingVersion": 1,
        "observedAt": now,
    }
    r1 = client.post("/api/v1/telemetry/identity/observations", json={"observations": [obs]}, headers=auth)
    assert r1.status_code == 200 and r1.json()["results"][0]["duplicate"] is False

    # Same observationId + same payload -> idempotent replay
    r2 = client.post("/api/v1/telemetry/identity/observations", json={"observations": [obs]}, headers=auth)
    assert r2.status_code == 200 and r2.json()["results"][0]["duplicate"] is True

    # Same observationId + different payload -> 409 OBSERVATION_CONFLICT
    r3 = client.post(
        "/api/v1/telemetry/identity/observations",
        json={"observations": [{**obs, "sourceSubjectKey": _sub_key("org-id-125", "large", "guid-B")}]},
        headers=auth,
    )
    assert r3.status_code == 409 and r3.json()["detail"]["errorCode"] == "OBSERVATION_CONFLICT"

    # Different observationId, same subjectRef -> different account -> 409 SUBJECT_REF_REBIND_DENIED
    r4 = client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    **obs,
                    "observationId": "obs-t26-2",
                    "sourceSubjectKey": _sub_key("org-id-125", "large", "guid-B"),
                }
            ]
        },
        headers=auth,
    )
    assert r4.status_code == 409 and r4.json()["detail"]["errorCode"] == "SUBJECT_REF_REBIND_DENIED"


@pytest.mark.dual_backend
def test_t13_t14_dept_heartbeat_dedup_late_arrival_and_conflict(managed_db_url: str) -> None:
    app, client, hdrs = _make_app(managed_db_url)
    for did in ("P", "Q", "R"):
        client.post(
            "/api/v1/admin/identity/resolutions",
            json={
                "action": "register_department",
                "targetId": did,
                "departmentId": did,
                "deptName": did,
                "sourceSystemId": "large",
                "externalDeptKey": did,
                "reason": "init",
            },
            headers=hdrs,
        )
    auth = _enroll(client, hdrs, "d-t14")
    skey = _sub_key("org-id-125", "large", "guid-t14")

    # 10 repeated heartbeats for dept Q at T=10:00 -> only 1 history row!
    for i in range(10):
        r = client.post(
            "/api/v1/telemetry/identity/observations",
            json={
                "observations": [
                    {
                        "schemaVersion": 1,
                        "observationId": f"obs-hb-{i}",
                        "sourceSystemId": "large",
                        "subjectRef": "ref-t14",
                        "sourceSubjectKey": skey,
                        "bindingVersion": 1,
                        "observedAt": f"2026-12-29T10:00:{i:02d}Z",
                        "departmentObservation": {"ref": f"dobs-hb-{i}", "sourceDepartmentKey": "Q", "method": "direct_dept_id"},
                    }
                ]
            },
            headers=auth,
        )
        assert r.status_code == 200, r.text

    # Late older observation for P at T=08:00 -> MUST NOT regress current dept from Q
    r_late = client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-late-p",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-t14",
                    "sourceSubjectKey": skey,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-29T08:00:00Z",
                    "departmentObservation": {"ref": "dobs-late-p", "sourceDepartmentKey": "P", "method": "direct_dept_id"},
                }
            ]
        },
        headers=auth,
    )
    assert r_late.status_code == 200

    # Same-timestamp conflict for R at T=10:00:00Z -> marked conflict
    r_conf = client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-conf-r",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-t14",
                    "sourceSubjectKey": skey,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-29T10:00:00Z",
                    "departmentObservation": {"ref": "dobs-conf-r", "sourceDepartmentKey": "R", "method": "direct_dept_id"},
                }
            ]
        },
        headers=auth,
    )
    assert r_conf.status_code == 200

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT current_business_department_id FROM telemetry_accounts WHERE organization_id = 'org-id-125'")
        assert str(cur.fetchone()["current_business_department_id"]) == "Q"
        cur.execute(
            "SELECT COUNT(*) AS cnt FROM account_department_history WHERE organization_id = 'org-id-125' AND status = 'conflict'"
        )
        assert int(cur.fetchone()["cnt"]) >= 1


@pytest.mark.dual_backend
def test_t20_multi_account_conflict_in_same_run(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    auth = _enroll(client, hdrs, "d-t20")
    for tag in ("A", "B"):
        client.post(
            "/api/v1/telemetry/identity/observations",
            json={
                "observations": [
                    {
                        "schemaVersion": 1,
                        "observationId": f"obs-t20-{tag}",
                        "sourceSystemId": "large",
                        "subjectRef": f"ref-{tag}",
                        "sourceSubjectKey": _sub_key("org-id-125", "large", f"guid-{tag}"),
                        "bindingVersion": 1,
                        "observedAt": "2026-12-28T01:00:00Z",
                    }
                ]
            },
            headers=auth,
        )
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-t20",
            "installationId": "d-t20",
            "firstSequence": 1,
            "lastSequence": 2,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-t20-1",
                    "installationId": "d-t20",
                    "sequence": 1,
                    "occurredAt": "2026-12-28T01:00:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": {
                        "sourceSystemId": "large",
                        "subjectRef": "ref-A",
                        "bindingVersion": 1,
                        "attributionState": "resolved",
                    },
                    "workflow": {"workflowId": "publicationIntake", "runId": "run-conflict"},
                    "trace": {"traceId": "trc-conflict"},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                },
                {
                    "schemaVersion": 1,
                    "eventId": "ev-t20-2",
                    "installationId": "d-t20",
                    "sequence": 2,
                    "occurredAt": "2026-12-28T01:00:01Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": {
                        "sourceSystemId": "large",
                        "subjectRef": "ref-B",
                        "bindingVersion": 1,
                        "attributionState": "resolved",
                    },
                    "workflow": {"workflowId": "publicationIntake", "runId": "run-conflict"},
                    "trace": {"traceId": "trc-conflict"},
                    "outcome": {"status": "success", "durationMs": 500, "certainty": "confirmed"},
                },
            ],
        },
        headers=auth,
    )
    assert r.status_code == 200
    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    assert cov["executions"] == 1
    assert cov["activeAccounts"] == 0
    assert cov["unresolvedByState"].get("conflict") == 1


@pytest.mark.dual_backend
def test_t45_t47_t48_rbac_and_resolution_audit(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    for did in ("P", "Q"):
        client.post(
            "/api/v1/admin/identity/resolutions",
            json={
                "action": "register_department",
                "targetId": did,
                "departmentId": did,
                "deptName": did,
                "sourceSystemId": "large",
                "externalDeptKey": did,
                "reason": "init",
            },
            headers=hdrs,
        )
    auth = _enroll(client, hdrs, "d-rbac")
    skey = _sub_key("org-id-125", "large", "guid-rbac")
    for idx, (did, ts) in enumerate([("P", "2026-12-28T01:00:00Z"), ("Q", "2026-12-29T01:00:00Z")]):
        client.post(
            "/api/v1/telemetry/identity/observations",
            json={
                "observations": [
                    {
                        "schemaVersion": 1,
                        "observationId": f"obs-rbac-{idx}",
                        "sourceSystemId": "large",
                        "subjectRef": "ref-rbac",
                        "sourceSubjectKey": skey,
                        "bindingVersion": 1,
                        "observedAt": ts,
                        "departmentObservation": {"ref": f"dobs-{did}", "sourceDepartmentKey": did, "method": "direct_dept_id"},
                    }
                ]
            },
            headers=auth,
        )
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"b-rbac-{idx}",
                "installationId": "d-rbac",
                "firstSequence": idx * 2 + 1,
                "lastSequence": idx * 2 + 2,
                "catalogIdentityState": "known",
                "catalogSchemaVersion": cat["schemaVersion"],
                "catalogVersion": cat["catalogVersion"],
                "catalogDigest": cat["contentDigest"],
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-rbac-{idx}-s",
                        "installationId": "d-rbac",
                        "sequence": idx * 2 + 1,
                        "occurredAt": ts,
                        "eventType": "workflow.started",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.5.0"},
                        "actor": {
                            "sourceSystemId": "large",
                            "subjectRef": "ref-rbac",
                            "bindingVersion": 1,
                            "departmentObservationRef": f"dobs-{did}",
                            "attributionState": "resolved",
                        },
                        "workflow": {"workflowId": "publicationIntake", "runId": f"run-rbac-{idx}"},
                        "trace": {"traceId": f"trc-rbac-{idx}"},
                        "outcome": {"status": "started", "certainty": "not_applicable"},
                    }
                ],
            },
            headers=auth,
        )

    # Department manager for P sees only P's 1 execution and CANNOT see currentDepartmentId=Q (T47)
    mgr_p = {"X-Admin-Key": "test-key", "X-Org-Id": "org-id-125", "X-Role": "department_manager", "X-Department-Id": "P"}
    lst_p = client.get("/api/v1/analytics/accounts", headers=mgr_p).json()
    assert len(lst_p["items"]) == 1
    assert lst_p["items"][0]["executions"] == 1
    assert lst_p["items"][0]["currentDepartmentId"] is None
    acct_id = lst_p["items"][0]["accountId"]

    det_p = client.get(f"/api/v1/analytics/accounts/{acct_id}", headers=mgr_p).json()
    assert det_p["executions"] == 1
    assert det_p["currentDepartmentId"] is None
    assert det_p["installations"] == []  # non-admin cannot inspect device IDs

    # Enterprise manager cannot mutate identity resolutions (T45)
    ent_mgr = {"X-Admin-Key": "test-key", "X-Org-Id": "org-id-125", "X-Role": "enterprise_manager"}
    r_deny = client.post(
        "/api/v1/admin/identity/resolutions",
        json={"action": "bind_department", "targetId": acct_id, "departmentId": "P", "reason": "unauthorized"},
        headers=ent_mgr,
    )
    assert r_deny.status_code == 403

    # Admin preview -> apply -> revert audit trail (T48)
    r_prev = client.post(
        "/api/v1/admin/identity/resolutions",
        json={
            "action": "bind_department",
            "targetId": acct_id,
            "departmentId": "P",
            "reason": "preview test",
            "previewOnly": True,
        },
        headers=hdrs,
    )
    assert r_prev.status_code == 200 and r_prev.json()["preview"] is True

    r_app = client.post(
        "/api/v1/admin/identity/resolutions",
        json={
            "action": "bind_department",
            "targetId": acct_id,
            "departmentId": "P",
            "reason": "manual fix",
            "idempotencyKey": "rev-idem-1",
        },
        headers=hdrs,
    )
    assert r_app.status_code == 200
    rev_id = r_app.json()["revisionId"]

    r_rev = client.post(
        "/api/v1/admin/identity/resolutions",
        json={"action": "revert_revision", "targetId": rev_id, "reason": "revert test"},
        headers=hdrs,
    )
    assert r_rev.status_code == 200 and r_rev.json()["revertedRevisionId"] == rev_id


@pytest.mark.dual_backend
def test_auto_register_verified_dept_and_alias_display(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    auth = _enroll(client, hdrs, "d-auto-dept")
    skey = _sub_key("org-id-125", "large", "guid-auto-dept")
    dept_guid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"

    # 1. Verified EASY observation with displayAlias + deptName + deptFullName auto-registers department
    resp = client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-auto-1",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-auto-1",
                    "sourceSubjectKey": skey,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-28T02:00:00Z",
                    "displayAlias": "李四",
                    "departmentObservation": {
                        "ref": "dobs-auto-1",
                        "sourceDepartmentKey": dept_guid,
                        "deptName": "流程一部",
                        "deptFullName": "专利中心/流程一部",
                        "method": "direct_dept_id",
                    },
                }
            ]
        },
        headers=auth,
    )
    assert resp.status_code == 200, resp.text
    r1 = resp.json()["results"][0]
    assert r1["departmentState"] == "resolved"

    # 2. full_path_candidate and nameless unregistered keys MUST NOT auto-resolve
    resp_neg = client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-neg-cand",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-auto-1",
                    "sourceSubjectKey": skey,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-28T02:01:00Z",
                    "departmentObservation": {
                        "ref": "dobs-neg-cand",
                        "sourceDepartmentKey": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                        "deptName": "候选部",
                        "deptFullName": "专利中心/候选部",
                        "method": "full_path_candidate",
                    },
                },
                {
                    "schemaVersion": 1,
                    "observationId": "obs-neg-noname",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-auto-1",
                    "sourceSubjectKey": skey,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-28T02:02:00Z",
                    "departmentObservation": {
                        "ref": "dobs-neg-noname",
                        "sourceDepartmentKey": "ffffffff-ffff-4fff-8fff-ffffffffffff",
                        "method": "direct_dept_id",
                    },
                },
            ]
        },
        headers=auth,
    )
    assert resp_neg.status_code == 200, resp_neg.text
    neg_by_id = {x["observationId"]: x for x in resp_neg.json()["results"]}
    assert neg_by_id["obs-neg-cand"]["departmentState"] == "ambiguous"
    assert neg_by_id["obs-neg-noname"]["departmentState"] == "unassigned"

    # 3. Upload a run event tied to ref-auto-1 + dobs-auto-1
    b_resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-auto-1",
            "installationId": "d-auto-dept",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-auto-1",
                    "installationId": "d-auto-dept",
                    "sequence": 1,
                    "occurredAt": "2026-12-28T02:05:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": {
                        "sourceSystemId": "large",
                        "subjectRef": "ref-auto-1",
                        "bindingVersion": 1,
                        "departmentObservationRef": "dobs-auto-1",
                        "attributionState": "resolved",
                    },
                    "workflow": {"workflowId": "publicationIntake", "runId": "run-auto-1"},
                    "trace": {"traceId": "trc-auto-1"},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                }
            ],
        },
        headers=auth,
    )
    assert b_resp.status_code == 200, b_resp.text

    # 4. Verify analytics accounts list/detail/search return displayAlias and Chinese department name
    lst = client.get("/api/v1/analytics/accounts", params={"q": "流程一部"}, headers=hdrs).json()
    assert len(lst["items"]) == 1
    item = lst["items"][0]
    assert item["displayAlias"] == "李四"
    assert item["currentDepartmentId"] == dept_guid
    assert item["currentDepartmentName"] == "流程一部"
    assert item["departmentsInRangeNames"][dept_guid] == "流程一部"

    det = client.get(f"/api/v1/analytics/accounts/{item['accountId']}", headers=hdrs).json()
    assert det["displayAlias"] == "李四"
    assert det["currentDepartmentName"] == "流程一部"
    assert det["departmentsInRangeNames"][dept_guid] == "流程一部"
    assert det["departmentHistory"][0]["department_name"] == "流程一部"

    # 5. Verify /api/v1/installations and detail expose latestAccount + businessDepartmentName with alias RBAC
    inst_list = client.get("/api/v1/installations", headers=hdrs).json()["items"]
    inst_row = next(i for i in inst_list if i["installation_id"] == "d-auto-dept")
    assert inst_row["latestAccount"]["displayAlias"] == "李四"
    assert inst_row["businessDepartmentName"] == "流程一部"

    inst_det = client.get("/api/v1/installations/d-auto-dept", headers=hdrs).json()["installation"]
    assert inst_det["latestAccount"]["displayAlias"] == "李四"
    assert inst_det["businessDepartmentName"] == "流程一部"

    dev_hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-id-125", "X-Role": "developer"}
    inst_dev_list = client.get("/api/v1/installations", headers=dev_hdrs).json()["items"]
    inst_dev_row = next(i for i in inst_dev_list if i["installation_id"] == "d-auto-dept")
    assert inst_dev_row["latestAccount"]["displayAlias"].startswith("账号-")
    assert inst_dev_row["latestAccount"]["displayAlias"] != "李四"
    assert inst_dev_row["businessDepartmentName"] == "流程一部"

    # 6. Verify /api/v1/workflow-runs and run detail expose resolved identity and observedAccountsCount
    runs_admin = client.get("/api/v1/workflow-runs", headers=hdrs).json()["items"]
    run_row = next(r for r in runs_admin if r["run_id"] == "run-auto-1")
    assert run_row["account_display_alias"] == "李四"
    assert run_row["business_department_name"] == "流程一部"
    assert run_row["identity_attribution_source"] == "run"

    run_det = client.get("/api/v1/installations/d-auto-dept/workflow-runs/run-auto-1", headers=hdrs).json()
    assert run_det["account_display_alias"] == "李四"
    assert run_det["business_department_name"] == "流程一部"

    runs_dev = client.get("/api/v1/workflow-runs", headers=dev_hdrs).json()["items"]
    run_dev_row = next(r for r in runs_dev if r["run_id"] == "run-auto-1")
    assert run_dev_row["account_display_alias"].startswith("账号-")
    assert run_dev_row["account_display_alias"] != "李四"
    assert run_dev_row["business_department_name"] == "流程一部"

    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    assert cov["observedAccountsCount"] == 1

    # 7. Verify legacy run without actor falls back to installation_fallback without mutating run state
    b_leg = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-auto-legacy",
            "installationId": "d-auto-dept",
            "firstSequence": 2,
            "lastSequence": 2,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-auto-legacy",
                    "installationId": "d-auto-dept",
                    "sequence": 2,
                    "occurredAt": "2026-12-28T02:10:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.0.0"},
                    "workflow": {"workflowId": "publicationIntake", "runId": "run-auto-legacy"},
                    "trace": {"traceId": "trc-auto-legacy"},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                }
            ],
        },
        headers=auth,
    )
    assert b_leg.status_code == 200, b_leg.text
    runs_after = client.get("/api/v1/workflow-runs", headers=hdrs).json()["items"]
    leg_row = next(r for r in runs_after if r["run_id"] == "run-auto-legacy")
    assert leg_row["identity_attribution_source"] == "installation_fallback"
    assert leg_row["account_display_alias"] is None
    assert leg_row["installation_account_alias"] == "李四"
    assert leg_row["installation_department_name"] == "流程一部"

    # 8. Verify /api/v1/analytics/departments counts bound terminal under its business department
    dep_res = client.get("/api/v1/analytics/departments", headers=hdrs).json()
    assert dep_res["summary"]["identifiedDepartments"] >= 1
    assert dep_res["summary"]["assignedTerminals"] >= 1
    assert dep_res["summary"]["unassignedTerminals"] == 0
    dep_item = next(d for d in dep_res["items"] if d["departmentId"] == dept_guid)
    assert dep_item["displayName"] == "流程一部"
    assert dep_item["enrolledTerminals"] >= 1

    # 9. Verify observed 0-run account is visible to system_admin but NOT to restricted department_manager
    skey_zero = _sub_key("org-id-125", "large", "guid-zero-run")
    client.post(
        "/api/v1/telemetry/identity/observations",
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-zero-1",
                    "sourceSystemId": "large",
                    "subjectRef": "ref-zero-1",
                    "sourceSubjectKey": skey_zero,
                    "bindingVersion": 1,
                    "observedAt": "2026-12-28T03:00:00Z",
                    "displayAlias": "王五",
                    "departmentObservation": {
                        "ref": "dobs-zero-1",
                        "sourceDepartmentKey": dept_guid,
                        "deptName": "流程一部",
                        "method": "direct_dept_id",
                    },
                }
            ]
        },
        headers=auth,
    )
    accts_admin = client.get("/api/v1/analytics/accounts", headers=hdrs).json()["items"]
    zero_item = next(a for a in accts_admin if a["displayAlias"] == "王五")
    assert zero_item["executions"] == 0
    assert zero_item["currentDepartmentName"] == "流程一部"

    mgr_hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-id-125", "X-Role": "department_manager", "X-Department-Id": dept_guid}
    accts_mgr = client.get("/api/v1/analytics/accounts", headers=mgr_hdrs).json()["items"]
    assert all(a["accountId"] != zero_item["accountId"] for a in accts_mgr)
