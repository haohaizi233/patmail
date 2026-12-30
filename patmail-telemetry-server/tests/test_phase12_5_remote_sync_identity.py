"""Phase 12.5 Account & Business-Department Remote Sync Scope Tests (F02, F07, T37-T40)."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app


def _make_app(db_url: str, org_id: str = "org-rs-125") -> tuple[Any, TestClient, dict[str, str]]:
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


def _enable_policy(client: TestClient, hdrs: dict[str, str]) -> None:
    draft = client.post(
        "/api/v1/policies/draft",
        json={
            "policyId": "enterprise-default",
            "remoteSync": {
                "enabled": True,
                "pollIntervalMinutes": 30,
                "idleGraceSeconds": 120,
                "busyRecheckMinutes": 5,
                "defaultTtlMinutes": 240,
                "maxRetries": 3,
                "allowedCommandTypes": ["FLUSH_PENDING", "RECONCILE_RETAINED"],
            },
        },
        headers=hdrs,
    )
    assert draft.status_code == 200, draft.text
    rev = draft.json()["revision"]
    pub = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev}, headers=hdrs)
    assert pub.status_code == 200, pub.text


def _sub_key(org_id: str, tag: str) -> str:
    return f"sub_v1_{hashlib.sha256(f'v1:{org_id}:large:{tag}'.encode()).hexdigest()}"


def _enroll_and_bind(
    client: TestClient,
    hdrs: dict[str, str],
    inst_id: str,
    bindings: list[tuple[str, str, str]],
) -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "OPS"}, headers=hdrs).json()
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
    )
    assert res.status_code == 200, res.text
    auth = {"Authorization": f"Bearer {res.json()['token']}"}
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    obs = []
    for tag, sref, dept_id in bindings:
        obs.append(
            {
                "schemaVersion": 1,
                "observationId": f"obs-{inst_id}-{sref}",
                "sourceSystemId": "large",
                "subjectRef": sref,
                "sourceSubjectKey": _sub_key("org-rs-125", tag),
                "bindingVersion": 1,
                "observedAt": now,
                "protocolCapabilities": ["identity_scope_v1"],
                "departmentObservation": {
                    "ref": f"dobs-{inst_id}-{sref}",
                    "sourceDepartmentKey": dept_id,
                    "method": "direct_dept_id",
                    "observedAt": now,
                },
            }
        )
    r = client.post("/api/v1/telemetry/identity/observations", json={"observations": obs}, headers=auth)
    assert r.status_code == 200, r.text
    return auth


def _create_scoped_cmd(
    client: TestClient,
    hdrs: dict[str, str],
    target: dict[str, Any],
    idem_key: str,
    cmd_type: str = "FLUSH_PENDING",
) -> dict[str, Any]:
    prev = client.post(
        "/api/v1/admin/sync-commands/preview",
        json={
            "type": cmd_type,
            "protocolVersion": 1,
            "target": target,
            "filter": {"workflowIds": []},
            "reason": "phase 12.5 scoped test",
            "ttlMinutes": 240,
        },
        headers=hdrs,
    )
    assert prev.status_code == 200, prev.text
    created = client.post(
        "/api/v1/admin/sync-commands",
        json={
            "type": cmd_type,
            "protocolVersion": 1,
            "target": target,
            "filter": {"workflowIds": []},
            "reason": "phase 12.5 scoped test",
            "ttlMinutes": 240,
            "previewVersion": prev.json()["previewVersion"],
        },
        headers={**hdrs, "Idempotency-Key": idem_key},
    )
    assert created.status_code in (200, 201), created.text
    return created.json()


def _make_ev(inst_id: str, eid: str, seq: int, sref: str, dref: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": eid,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "eventType": "workflow.started",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.5.0"},
        "actor": {
            "sourceSystemId": "large",
            "subjectRef": sref,
            "bindingVersion": 1,
            "departmentObservationRef": dref,
            "attributionState": "resolved",
        },
        "workflow": {"workflowId": "publicationIntake", "runId": f"run-{eid}"},
        "trace": {"traceId": f"trc-{eid}"},
        "outcome": {"status": "started", "certainty": "not_applicable"},
    }


def _batch(inst_id: str, bid: str, cmd_id: str, gen: int, events: list[dict[str, Any]]) -> dict[str, Any]:
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    seqs = [int(e["sequence"]) for e in events]
    return {
        "protocolVersion": 1,
        "batchId": bid,
        "installationId": inst_id,
        "firstSequence": min(seqs),
        "lastSequence": max(seqs),
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "syncTrigger": "remote_command",
        "rootTrigger": "remote_command",
        "commandId": cmd_id,
        "leaseGeneration": gen,
        "events": events,
    }


@pytest.mark.dual_backend
def test_f07_and_f02_account_and_business_dept_scoped_commands(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    _enable_policy(client, hdrs)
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

    # F07 topology: A on DEV-D1+DEV-D2, B on DEV-D2+DEV-D3
    auth1 = _enroll_and_bind(client, hdrs, "DEV-D1", [("A", "ref-d1-A", "P")])
    auth2 = _enroll_and_bind(client, hdrs, "DEV-D2", [("A", "ref-d2-A", "P"), ("B", "ref-d2-B", "Q")])
    auth3 = _enroll_and_bind(client, hdrs, "DEV-D3", [("B", "ref-d3-B", "Q")])

    # Seed events so business_department P/Q has verified event_attributions
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    for inst_id, auth, ev in [
        ("DEV-D1", auth1, _make_ev("DEV-D1", "seed-d1-A", 1, "ref-d1-A", "dobs-DEV-D1-ref-d1-A")),
        ("DEV-D2", auth2, _make_ev("DEV-D2", "seed-d2-A", 1, "ref-d2-A", "dobs-DEV-D2-ref-d2-A")),
        ("DEV-D2", auth2, _make_ev("DEV-D2", "seed-d2-B", 2, "ref-d2-B", "dobs-DEV-D2-ref-d2-B")),
        ("DEV-D3", auth3, _make_ev("DEV-D3", "seed-d3-B", 1, "ref-d3-B", "dobs-DEV-D3-ref-d3-B")),
    ]:
        r = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"seed-{ev['eventId']}",
                "installationId": inst_id,
                "firstSequence": ev["sequence"],
                "lastSequence": ev["sequence"],
                "catalogIdentityState": "known",
                "catalogSchemaVersion": cat["schemaVersion"],
                "catalogVersion": cat["catalogVersion"],
                "catalogDigest": cat["contentDigest"],
                "events": [ev],
            },
            headers=auth,
        )
        assert r.status_code == 200, r.text

    accts = client.get("/api/v1/analytics/accounts", headers=hdrs).json()["items"]
    assert len(accts) == 2
    acct_by_dept = {a["currentDepartmentId"]: a["accountId"] for a in accts}
    acct_a = acct_by_dept["P"]
    acct_b = acct_by_dept["Q"]

    # 1. Target A+B -> exactly 3 device targets (DEV-D2 deduplicated!)
    cmd_ab = _create_scoped_cmd(client, hdrs, {"kind": "accounts", "accountIds": [acct_a, acct_b]}, "k-f07-ab")
    assert cmd_ab["frozenTargetCount"] == 3
    claim_d2_ab = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": "cr-d2-ab",
            "protocolVersion": 1,
            "supportedCommandTypes": ["FLUSH_PENDING"],
            "supportedCapabilities": ["identity_scope_v1"],
        },
        headers=auth2,
    )
    assert claim_d2_ab.status_code == 200
    d2_ab_refs = {c["subjectRef"] for c in claim_d2_ab.json()["filter"]["identityScope"]["clauses"]}
    assert d2_ab_refs == {"ref-d2-A", "ref-d2-B"}
    # Cancel ab command and finish DEV-D2's leased target to free its global lease slot
    client.post(f"/api/v1/admin/sync-commands/{cmd_ab['commandId']}/cancel", json={"reason": "cleanup"}, headers=hdrs)
    client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_ab['commandId']}/finish",
        json={
            "leaseGeneration": claim_d2_ab.json()["leaseGeneration"],
            "attempt": 1,
            "resultStatus": "cancelled",
            "targetCount": 0,
        },
        headers=auth2,
    )

    # 2. Target ONLY A -> DEV-D1, DEV-D2. DEV-D2 ONLY receives A's subjectRef!
    cmd_a = _create_scoped_cmd(client, hdrs, {"kind": "account", "accountIds": [acct_a]}, "k-f07-a")
    assert cmd_a["frozenTargetCount"] == 2
    claim_d2_a = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": "cr-d2-a",
            "protocolVersion": 1,
            "supportedCommandTypes": ["FLUSH_PENDING"],
            "supportedCapabilities": ["identity_scope_v1"],
        },
        headers=auth2,
    )
    assert claim_d2_a.status_code == 200
    d2_a_refs = {c["subjectRef"] for c in claim_d2_a.json()["filter"]["identityScope"]["clauses"]}
    assert d2_a_refs == {"ref-d2-A"}

    # T40: Submitting B's event on A-only command MUST be rejected 400 COMMAND_IDENTITY_SCOPE_VIOLATION!
    bad_batch = _batch(
        "DEV-D2",
        "b-t40-bad",
        cmd_a["commandId"],
        claim_d2_a.json()["leaseGeneration"],
        [_make_ev("DEV-D2", "ev-t40-B", 10, "ref-d2-B", "dobs-DEV-D2-ref-d2-B")],
    )
    r_bad = client.post("/api/v1/telemetry/events/batch", json=bad_batch, headers=auth2)
    assert r_bad.status_code == 400 and r_bad.json()["detail"]["errorCode"] == "COMMAND_IDENTITY_SCOPE_VIOLATION"

    # Submitting A's event on A-only command succeeds!
    ok_batch = _batch(
        "DEV-D2",
        "b-t40-ok",
        cmd_a["commandId"],
        claim_d2_a.json()["leaseGeneration"],
        [_make_ev("DEV-D2", "ev-t40-A", 11, "ref-d2-A", "dobs-DEV-D2-ref-d2-A")],
    )
    r_ok = client.post("/api/v1/telemetry/events/batch", json=ok_batch, headers=auth2)
    assert r_ok.status_code == 200

    # 3. Target business_department Q -> D2 and D3 ONLY, D2 clause only allows B!
    cmd_q = _create_scoped_cmd(client, hdrs, {"kind": "business_department", "businessDepartmentId": "Q"}, "k-f07-q")
    assert cmd_q["frozenTargetCount"] == 2
    claim_d3_q = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": "cr-d3-q",
            "protocolVersion": 1,
            "supportedCommandTypes": ["FLUSH_PENDING"],
            "supportedCapabilities": ["identity_scope_v1"],
        },
        headers=auth3,
    )
    assert claim_d3_q.status_code == 200
    assert {c["subjectRef"] for c in claim_d3_q.json()["filter"]["identityScope"]["clauses"]} == {"ref-d3-B"}


@pytest.mark.dual_backend
def test_t39_old_client_without_identity_scope_v1_marked_unsupported(managed_db_url: str) -> None:
    app, client, hdrs = _make_app(managed_db_url)
    _enable_policy(client, hdrs)
    auth = _enroll_and_bind(client, hdrs, "D-OLD", [("A", "ref-old-A", "P")])
    accts = client.get("/api/v1/analytics/accounts", headers=hdrs).json()
    # Create an observation-only account id lookup since no events yet
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT account_id FROM telemetry_accounts WHERE organization_id = 'org-rs-125'")
        acct_a = str(cur.fetchone()["account_id"])
    assert accts is not None

    cmd = _create_scoped_cmd(client, hdrs, {"kind": "account", "accountIds": [acct_a]}, "k-t39-old")
    # Old client claims WITHOUT supportedCapabilities=['identity_scope_v1']
    claim = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-old-1", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
        headers=auth,
    )
    assert claim.status_code == 204

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT status, wait_reason FROM sync_command_targets WHERE command_id = ? AND installation_id = 'D-OLD'"
            ),
            (cmd["commandId"],),
        )
        row = cur.fetchone()
        assert str(row["status"]) == "unsupported"
        assert str(row["wait_reason"]) == "client_missing_identity_scope_v1"


@pytest.mark.dual_backend
def test_t43_account_dual_view_partial_when_one_device_offline_and_t40_reconcile_scope_block(managed_db_url: str) -> None:
    _, client, hdrs = _make_app(managed_db_url)
    _enable_policy(client, hdrs)
    auth1 = _enroll_and_bind(client, hdrs, "DEV-DV1", [("A", "ref-dv1-A", "P")])
    auth2 = _enroll_and_bind(client, hdrs, "DEV-DV2", [("A", "ref-dv2-A", "P"), ("B", "ref-dv2-B", "Q")])

    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    r_seed = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "seed-dv1",
            "installationId": "DEV-DV1",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [_make_ev("DEV-DV1", "ev-dv1-A", 1, "ref-dv1-A", "dobs-DEV-DV1-ref-dv1-A")],
        },
        headers=auth1,
    )
    assert r_seed.status_code == 200
    acct_a = client.get("/api/v1/analytics/accounts", headers=hdrs).json()["items"][0]["accountId"]

    # Create RECONCILE_RETAINED command for A across DEV-DV1 and DEV-DV2
    cmd = _create_scoped_cmd(client, hdrs, {"kind": "account", "accountIds": [acct_a]}, "k-dv-rec", cmd_type="RECONCILE_RETAINED")
    assert cmd["frozenTargetCount"] == 2

    # Only DEV-DV1 finishes empty; DEV-DV2 stays queued (offline)
    c1 = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": "cr-dv1",
            "protocolVersion": 1,
            "supportedCommandTypes": ["RECONCILE_RETAINED"],
            "supportedCapabilities": ["identity_scope_v1"],
        },
        headers=auth1,
    )
    assert c1.status_code == 200
    f1 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd['commandId']}/finish",
        json={"leaseGeneration": c1.json()["leaseGeneration"], "attempt": 1, "resultStatus": "empty", "targetCount": 0},
        headers=auth1,
    )
    assert f1.status_code == 200

    # T43: Account A has 1 completed + 1 queued device -> MUST be "partial", NOT "succeeded"!
    detail = client.get(f"/api/v1/admin/sync-commands/{cmd['commandId']}", headers=hdrs).json()
    assert len(detail["accountStatuses"]) == 1
    assert detail["accountStatuses"][0]["accountId"] == acct_a
    assert detail["accountStatuses"][0]["status"] == "partial"
    assert detail["accountStatuses"][0]["targetDeviceCount"] == 2
    assert detail["accountStatuses"][0]["completedDeviceCount"] == 1

    # T40: DEV-DV2 claims and tries to reconcile B's eventRef on A-only command -> 400 COMMAND_IDENTITY_SCOPE_VIOLATION!
    c2 = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": "cr-dv2",
            "protocolVersion": 1,
            "supportedCommandTypes": ["RECONCILE_RETAINED"],
            "supportedCapabilities": ["identity_scope_v1"],
        },
        headers=auth2,
    )
    assert c2.status_code == 200
    r_bad_rec = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd['commandId']}/reconcile",
        json={
            "leaseGeneration": c2.json()["leaseGeneration"],
            "pageIndex": 0,
            "eventRefs": [
                {
                    "eventId": "ev-secret-B",
                    "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                    "workflowId": "publicationIntake",
                    "subjectRef": "ref-dv2-B",
                    "bindingVersion": 1,
                    "departmentObservationRef": "dobs-DEV-DV2-ref-dv2-B",
                }
            ],
        },
        headers=auth2,
    )
    assert r_bad_rec.status_code == 400 and r_bad_rec.json()["detail"]["errorCode"] == "COMMAND_IDENTITY_SCOPE_VIOLATION"


@pytest.mark.dual_backend
def test_list_command_targets_includes_account_alias_source_and_business_dept(managed_db_url: str) -> None:
    app, client, hdrs = _make_app(managed_db_url)
    _enable_policy(client, hdrs)
    _enroll_and_bind(client, hdrs, "DEV-ENRICH", [("A", "ref-enrich-A", "P")])

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("SELECT account_id FROM telemetry_accounts WHERE organization_id = ?"),
            ("org-rs-125",),
        )
        acct_a = str(cur.fetchone()["account_id"])
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE telemetry_accounts SET display_alias = ?, source_system_id = ?, current_business_department_id = ? "
                "WHERE organization_id = ? AND account_id = ?"
            ),
            ("张志梅", "large", "dept-proc", "org-rs-125", acct_a),
        )
        cur.execute(
            app.state.db.adapt_sql(
                "INSERT INTO departments (organization_id, department_id, name, created_at) VALUES (?, ?, ?, ?)"
            ),
            ("org-rs-125", "dept-proc", "大客户流程管理部", datetime.now(UTC).isoformat().replace("+00:00", "Z")),
        )

    cmd = _create_scoped_cmd(client, hdrs, {"kind": "account", "accountIds": [acct_a]}, "k-enrich-targets")
    res = client.get(f"/api/v1/admin/sync-commands/{cmd['commandId']}/targets", headers=hdrs)
    assert res.status_code == 200
    items = res.json()["items"]
    assert len(items) == 1
    item = items[0]
    assert item["accountId"] == acct_a
    assert item["accountDisplayAlias"] == "张志梅"
    assert item["sourceSystemId"] == "large"
    assert item["businessDepartmentId"] == "dept-proc"
    assert item["businessDepartmentName"] == "大客户流程管理部"
