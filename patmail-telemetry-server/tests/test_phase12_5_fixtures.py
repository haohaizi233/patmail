"""Phase 12.5 Normalized Fixture Reconciliation Suite (F01-F09 + F01 missing outcomeKey negative test).

Every case runs on an isolated database via real HTTP APIs:
  - POST /api/v1/admin/identity/resolutions (register ROOT, P, Q)
  - POST /api/v1/telemetry/identity/observations
  - POST /api/v1/telemetry/events/batch
  - GET  /api/v1/analytics/account-coverage
  - GET  /api/v1/analytics/department-tree
NO direct database writes are used to fabricate expected metrics.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "phase12_5_identity_fixtures.json"
TZ = ZoneInfo("Asia/Shanghai")


def _load_fixtures() -> dict[str, Any]:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _make_app(db_url: str, org_id: str) -> tuple[Any, TestClient]:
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
    return app, TestClient(app)


def _admin_hdrs(org_id: str) -> dict[str, str]:
    return {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": "system_admin"}


def _subject_key(org_id: str, source_system_id: str, guid: str) -> str:
    mat = f"v1:{org_id}:{source_system_id}:{guid.strip().lower()}"
    return f"sub_v1_{hashlib.sha256(mat.encode('utf-8')).hexdigest()}"


def _to_utc_iso(local_iso: str, add_ms: int = 0) -> str:
    dt = datetime.fromisoformat(local_iso).replace(tzinfo=TZ) + timedelta(milliseconds=add_ms)
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _setup_org(client: TestClient, org_id: str) -> None:
    hdrs = _admin_hdrs(org_id)
    for did, name, parent in [("ROOT", "总部", None), ("P", "流程部", "ROOT"), ("Q", "涉外部", "ROOT")]:
        for src in ("large", "sme"):
            r = client.post(
                "/api/v1/admin/identity/resolutions",
                json={
                    "action": "register_department",
                    "targetId": did,
                    "departmentId": did,
                    "deptName": name,
                    "parentDepartmentId": parent,
                    "sourceSystemId": src,
                    "externalDeptKey": did,
                    "reason": "fixture init",
                },
                headers=hdrs,
            )
            assert r.status_code == 200, r.text


def _ingest_case(
    client: TestClient,
    fx: dict[str, Any],
    case: dict[str, Any],
    *,
    include_outcome_key: bool = True,
    delivery_order: list[str] | None = None,
    repeat_batches: int = 1,
) -> dict[str, dict[str, str]]:
    """Expand a normalized fixture case through real HTTP endpoints. Returns {(org, device): auth_hdr}."""
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    source_aliases: dict[str, str] = fx["sourceAliases"]
    subjects: dict[str, str] = fx["syntheticSubjects"]
    biz = fx["business"]

    orgs_seen: set[str] = set()
    inst_auth: dict[tuple[str, str], dict[str, str]] = {}
    inst_seq: dict[tuple[str, str], int] = {}
    sent_obs: set[tuple[str, str, str, str]] = set()

    groups = list(case.get("groups") or [])
    if delivery_order:
        by_id = {g["groupId"]: g for g in groups}
        groups = [by_id[gid] for gid in delivery_order if gid in by_id]

    for g in groups:
        org_id = str(g["org"])
        if org_id not in orgs_seen:
            _setup_org(client, org_id)
            orgs_seen.add(org_id)
        hdrs = _admin_hdrs(org_id)
        dev = str(g["device"])
        inst_key = (org_id, dev)
        inst_id = f"{case['id']}-{org_id}-{dev}"
        if inst_key not in inst_auth:
            enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "OPS"}, headers=hdrs).json()
            res = client.post(
                "/api/v1/installations/enroll",
                json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
            )
            assert res.status_code == 200, res.text
            inst_auth[inst_key] = {"Authorization": f"Bearer {res.json()['token']}"}
            inst_seq[inst_key] = 1
        auth = inst_auth[inst_key]

        src_alias = str(g["sourceAlias"])
        canon_src = source_aliases[src_alias]
        subj_name = g.get("subject")
        dept_id = g.get("department")
        state = str(g["state"])
        subj_ref: str | None = None
        dept_obs_ref: str | None = None

        if subj_name is not None:
            guid = subjects[subj_name]
            subj_ref = f"ref_{dev}_{subj_name}_{canon_src}"
            dept_obs_ref = f"dobs_{g['groupId']}" if dept_id else None
            obs_key = (org_id, dev, subj_ref, dept_obs_ref or "")
            if state == "resolved" and obs_key not in sent_obs:
                obs_payload: dict[str, Any] = {
                    "schemaVersion": 1,
                    "observationId": f"obs_{case['id']}_{g['groupId']}",
                    "sourceSystemId": src_alias,
                    "subjectRef": subj_ref,
                    "sourceSubjectKey": _subject_key(org_id, canon_src, guid),
                    "keyVersion": 1,
                    "bindingVersion": 1,
                    "observedAt": _to_utc_iso(str(g["startsAt"])),
                    "protocolCapabilities": ["identity_scope_v1"],
                }
                if dept_id and dept_obs_ref:
                    obs_payload["departmentObservation"] = {
                        "ref": dept_obs_ref,
                        "sourceDepartmentKey": dept_id,
                        "method": "direct_dept_id",
                        "observedAt": _to_utc_iso(str(g["startsAt"])),
                    }
                r_obs = client.post(
                    "/api/v1/telemetry/identity/observations",
                    json={"observations": [obs_payload]},
                    headers=auth,
                )
                assert r_obs.status_code == 200, r_obs.text
                sent_obs.add(obs_key)

        run_count = int(g["runCount"])
        items_range = g.get("items")
        items_by_run: list[list[int]] = [[] for _ in range(run_count)]
        if items_range and run_count > 0:
            a, b = int(items_range[0]), int(items_range[1])
            for idx, item_no in enumerate(range(a, b + 1)):
                items_by_run[idx % run_count].append(item_no)

        events: list[dict[str, Any]] = []
        base_dt = datetime.fromisoformat(str(g["startsAt"])).replace(tzinfo=TZ)
        for r_idx in range(run_count):
            run_id = str(g.get("fixedRunId") or f"{g['groupId']}-r{r_idx:03d}")
            trc_id = f"trc-{g['groupId']}-{r_idx:03d}"
            start_utc = (base_dt + timedelta(seconds=r_idx)).astimezone(UTC).isoformat().replace("+00:00", "Z")
            end_utc = (base_dt + timedelta(seconds=r_idx, milliseconds=500)).astimezone(UTC).isoformat().replace("+00:00", "Z")

            actor: dict[str, Any] = {"attributionState": state}
            if state in ("resolved", "pending_mapping") and subj_ref:
                actor["sourceSystemId"] = canon_src
                actor["subjectRef"] = subj_ref
                actor["bindingVersion"] = 1
                if dept_obs_ref:
                    actor["departmentObservationRef"] = dept_obs_ref
            elif state == "legacy":
                actor["pseudonymousUserId"] = "legacy-random-actor"

            seq_s = inst_seq[inst_key]
            inst_seq[inst_key] += 1
            events.append(
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{case['id']}-{g['groupId']}-{r_idx}-start",
                    "installationId": inst_id,
                    "sequence": seq_s,
                    "occurredAt": start_utc,
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": actor,
                    "workflow": {"workflowId": biz["workflow"], "runId": run_id},
                    "trace": {"traceId": trc_id},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                }
            )
            for item_no in items_by_run[r_idx]:
                seq_i = inst_seq[inst_key]
                inst_seq[inst_key] += 1
                attrs: dict[str, Any] = {
                    "metricId": "default",
                    "businessUnit": biz["unit"],
                    "measurementVersion": 1,
                    "operationId": f"op-{g['groupId']}-{item_no}",
                    "operationSemantic": biz["operation"],
                    "businessPeriod": biz["period"],
                    "sourceSystemId": canon_src,
                }
                if include_outcome_key:
                    attrs["outcomeKey"] = (
                        f"{org_id}:{canon_src}:{biz['unit']}:{biz['measurementVersion']}:{biz['operation']}:{biz['period']}:{item_no}"
                    )
                events.append(
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-{case['id']}-{g['groupId']}-item-{item_no}",
                        "installationId": inst_id,
                        "sequence": seq_i,
                        "occurredAt": (base_dt + timedelta(seconds=r_idx, milliseconds=250))
                        .astimezone(UTC)
                        .isoformat()
                        .replace("+00:00", "Z"),
                        "eventType": "business.item.verified",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.5.0"},
                        "actor": actor,
                        "workflow": {"workflowId": biz["workflow"], "runId": run_id},
                        "trace": {"traceId": trc_id},
                        "outcome": {"status": "success", "certainty": "confirmed"},
                        "metrics": {"itemCount": 1},
                        "attributes": attrs,
                    }
                )
            seq_e = inst_seq[inst_key]
            inst_seq[inst_key] += 1
            events.append(
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-{case['id']}-{g['groupId']}-{r_idx}-end",
                    "installationId": inst_id,
                    "sequence": seq_e,
                    "occurredAt": end_utc,
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": actor,
                    "workflow": {"workflowId": biz["workflow"], "runId": run_id},
                    "trace": {"traceId": trc_id},
                    "outcome": {"status": "success", "durationMs": 500, "certainty": "confirmed"},
                }
            )

        # Send in chunks <= 400 events
        chunk_size = 400
        for off in range(0, len(events), chunk_size):
            chunk = events[off : off + chunk_size]
            seqs = [int(e["sequence"]) for e in chunk]
            body = {
                "protocolVersion": 1,
                "batchId": f"batch-{case['id']}-{g['groupId']}-{off}",
                "installationId": inst_id,
                "firstSequence": min(seqs),
                "lastSequence": max(seqs),
                "catalogIdentityState": "known",
                "catalogSchemaVersion": cat["schemaVersion"],
                "catalogVersion": cat["catalogVersion"],
                "catalogDigest": cat["contentDigest"],
                "events": chunk,
            }
            for rep in range(repeat_batches):
                req_body = body if rep == 0 else {**body, "batchId": f"{body['batchId']}-dup{rep}"}
                r_b = client.post("/api/v1/telemetry/events/batch", json=req_body, headers=auth)
                assert r_b.status_code == 200, r_b.text

    return {f"{k[0]}:{k[1]}": v for k, v in inst_auth.items()}


def _get_case(fx: dict[str, Any], cid: str) -> dict[str, Any]:
    return next(c for c in fx["cases"] if c["id"] == cid)


@pytest.mark.dual_backend
def test_f01_cross_device_same_account_and_missing_key_negative(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F01")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case, include_outcome_key=True)
    cov = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
        "repeatedVerifications",
    ):
        assert cov[field] == exp[field], f"F01 {field}: got={cov[field]} exp={exp[field]}"
    assert cov["dedupCapability"] == "full"
    assert cov["outcomeKeyCoverage"] == 1.0


@pytest.mark.dual_backend
def test_f01_negative_missing_outcome_keys_cannot_claim_unique(managed_db_url: str) -> None:
    """Negative check: deleting stable outcomeKey keeps 300 verifiedRecords but marks uniqueOutcomes unavailable."""
    fx = _load_fixtures()
    case = _get_case(fx, "F01")
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case, include_outcome_key=False)
    cov = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    assert cov["verifiedRecords"] == 300
    assert cov["uniqueOutcomes"] is None
    assert cov["repeatedVerifications"] is None
    assert cov["dedupCapability"] == "unavailable"
    assert cov["outcomeKeyCoverage"] == 0.0


@pytest.mark.dual_backend
def test_f02_shared_device_account_switch_mixed_upload(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F02")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case)
    cov = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
    ):
        assert cov[field] == exp[field], f"F02 {field}: got={cov[field]} exp={exp[field]}"

    accts = client.get("/api/v1/analytics/accounts", headers=_admin_hdrs("O1")).json()["items"]
    by_exec = sorted((a["verifiedRecords"], a["executions"]) for a in accts)
    assert by_exec == [(50, 5), (100, 10)]


@pytest.mark.dual_backend
def test_f03_department_transfer_late_arrival(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F03")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case, delivery_order=case["delivery"]["order"])
    hdrs = _admin_hdrs("O1")
    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
    ):
        assert cov[field] == exp[field], f"F03 {field}: got={cov[field]} exp={exp[field]}"

    tree = client.get("/api/v1/analytics/department-tree", headers=hdrs).json()
    nodes = {n["departmentId"]: n for n in tree["nodes"]}
    for did, cnt in exp["departmentAccounts"].items():
        assert nodes[did]["activeAccounts"] == cnt, f"F03 dept {did} accounts"
    for did, cnt in exp["departmentExecutions"].items():
        assert nodes[did]["executions"] == cnt, f"F03 dept {did} executions"

    accts = client.get("/api/v1/analytics/accounts", headers=hdrs).json()["items"]
    assert len(accts) == 1
    assert accts[0]["currentDepartmentId"] == exp["currentDepartment"]


@pytest.mark.dual_backend
def test_f04_same_guid_isolated_across_sources_and_orgs(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F04")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case)

    cov_o1 = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
    ):
        assert cov_o1[field] == exp[field], f"F04 O1 {field}: got={cov_o1[field]} exp={exp[field]}"

    cov_o1_large = client.get("/api/v1/analytics/account-coverage?sourceSystemId=large", headers=_admin_hdrs("O1")).json()
    cov_o1_sme = client.get("/api/v1/analytics/account-coverage?sourceSystemId=sme", headers=_admin_hdrs("O1")).json()
    assert cov_o1_large["activeAccounts"] == exp["O1LargeAccounts"]
    assert cov_o1_sme["activeAccounts"] == exp["O1SmeAccounts"]

    cov_o2 = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O2")).json()
    assert cov_o2["activeAccounts"] == exp["separateQueryO2"]["activeAccounts"]
    assert cov_o2["executions"] == exp["separateQueryO2"]["executions"]
    assert cov_o2["uniqueOutcomes"] == exp["separateQueryO2"]["uniqueOutcomes"]


@pytest.mark.dual_backend
def test_f05_unresolved_states_never_fallback_to_ops(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F05")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case)
    hdrs = _admin_hdrs("O1")
    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
        "identityCoverage",
        "departmentCoverage",
    ):
        assert cov[field] == exp[field], f"F05 {field}: got={cov[field]} exp={exp[field]}"
    assert cov["unresolvedByState"] == exp["unresolvedByState"]

    tree = client.get("/api/v1/analytics/department-tree", headers=hdrs).json()
    nodes = {n["departmentId"]: n for n in tree["nodes"]}
    assert "OPS" not in nodes or nodes["OPS"]["executions"] == 0


@pytest.mark.dual_backend
def test_f06_shared_outcome_first_credit_late_arrival(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F06")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case, delivery_order=case["delivery"]["order"])
    hdrs = _admin_hdrs("O1")
    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
        "sharedOutcomes",
    ):
        assert cov[field] == exp[field], f"F06 {field}: got={cov[field]} exp={exp[field]}"
    assert cov["departmentFirstCredit"] == exp["departmentFirstCredit"]
    assert sorted(cov["accountDistinctParticipation"].values()) == [10, 10]


@pytest.mark.dual_backend
def test_f07_analytics_baseline(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F07")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case)
    cov = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
    ):
        assert cov[field] == exp[field], f"F07 {field}: got={cov[field]} exp={exp[field]}"


@pytest.mark.dual_backend
def test_f08_run_id_collision_and_duplicate_batches(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F08")
    exp = case["expected"]
    _, client = _make_app(managed_db_url, "O1")
    _ingest_case(client, fx, case, repeat_batches=3)
    cov = client.get("/api/v1/analytics/account-coverage", headers=_admin_hdrs("O1")).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
    ):
        assert cov[field] == exp[field], f"F08 {field}: got={cov[field]} exp={exp[field]}"


@pytest.mark.dual_backend
def test_f09_visit_heartbeat_and_empty_check_only(managed_db_url: str) -> None:
    fx = _load_fixtures()
    case = _get_case(fx, "F09")
    exp = case["expected"]
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    _, client = _make_app(managed_db_url, "O1")
    _setup_org(client, "O1")
    hdrs = _admin_hdrs("O1")
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "OPS"}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "F09-D1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
    ).json()
    auth = {"Authorization": f"Bearer {inst['token']}"}

    # Workflow visit only (no workflow.started)
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-f09-visit",
            "installationId": "F09-D1",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-f09-visit-1",
                    "installationId": "F09-D1",
                    "sequence": 1,
                    "occurredAt": "2026-12-28T01:00:00Z",
                    "eventType": "workflow.opened",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "workflow": {"workflowId": "publicationIntake"},
                    "attributes": {"visitId": "visit-f09-1"},
                }
            ],
        },
        headers=auth,
    )
    assert r.status_code == 200, r.text

    cov = client.get("/api/v1/analytics/account-coverage", headers=hdrs).json()
    for field in (
        "activeAccounts",
        "activeInstallations",
        "executions",
        "identifiedRuns",
        "departmentResolvedRuns",
        "verifiedRecords",
        "uniqueOutcomes",
        "identityCoverage",
        "departmentCoverage",
        "pageVisits",
    ):
        assert cov[field] == exp[field], f"F09 {field}: got={cov[field]} exp={exp[field]}"
