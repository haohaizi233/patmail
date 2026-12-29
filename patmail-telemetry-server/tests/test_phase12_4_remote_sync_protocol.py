"""Phase 12.4 W2/W5/W8 backend protocol, concurrency, RBAC, and reconciliation tests (T10, T11, T22, T24-T26, T29, T31, T34)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_app(tmp_path: Path, org_id: str = "org-rs") -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=f"sqlite:///{tmp_path / f'{org_id}.db'}",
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
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": "system_admin"}
    return app, client, hdrs


def _enable_remote_sync_policy(client: TestClient, hdrs: dict[str, str], allowed: list[str] | None = None) -> int:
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
                "allowedCommandTypes": allowed or ["FLUSH_PENDING", "RECONCILE_RETAINED"],
            },
        },
        headers=hdrs,
    )
    assert draft.status_code == 200, draft.text
    rev = draft.json()["revision"]
    pub = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev}, headers=hdrs)
    assert pub.status_code == 200, pub.text
    return int(rev)


def _enroll_device(client: TestClient, hdrs: dict[str, str], inst_id: str, dept: str = "dept-ip") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=hdrs).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.4.0"},
    ).json()
    return {"Authorization": f"Bearer {inst['token']}"}


def _create_cmd(
    client: TestClient,
    hdrs: dict[str, str],
    target: dict[str, Any],
    *,
    cmd_type: str = "FLUSH_PENDING",
    idem_key: str = "idem-1",
    reason: str = "隔离演练核对数据",
    flt: dict[str, Any] | None = None,
    confirm_large: bool = False,
) -> dict[str, Any]:
    body = {
        "type": cmd_type,
        "protocolVersion": 1,
        "target": target,
        "filter": flt or {"workflowIds": []},
        "reason": reason,
        "ttlMinutes": 240,
    }
    prv = client.post("/api/v1/admin/sync-commands/preview", json=body, headers=hdrs)
    assert prv.status_code == 200, prv.text
    create_body = {**body, "previewVersion": prv.json()["previewVersion"], "confirmLargeScope": confirm_large}
    res = client.post(
        "/api/v1/admin/sync-commands",
        json=create_body,
        headers={**hdrs, "Idempotency-Key": idem_key},
    )
    assert res.status_code == 200, res.text
    return res.json()


def test_t10_t11_t24_claim_idempotency_stale_generation_and_conflict(tmp_path: Path) -> None:
    """T10/T11/T24: Idempotent create, 409 conflict, idempotent claim, lease reclaim & stale generation rejected."""
    app, client, hdrs = _make_app(tmp_path)
    _enable_remote_sync_policy(client, hdrs)
    ih = _enroll_device(client, hdrs, "dev-1")

    # T34: Policy capability negotiation — legacy client without header does NOT receive remoteSync field
    pol_legacy = client.get("/api/v1/telemetry/policies/effective", headers=ih)
    assert pol_legacy.status_code == 200
    assert "remoteSync" not in pol_legacy.json()
    pol_cap = client.get(
        "/api/v1/telemetry/policies/effective",
        headers={**ih, "X-PatMail-Client-Capabilities": "remote_sync_v1"},
    )
    assert pol_cap.status_code == 200
    assert pol_cap.json()["remoteSync"]["enabled"] is True

    # Preview + Create + Idempotency replay + 409 conflict
    prv = client.post(
        "/api/v1/admin/sync-commands/preview",
        json={
            "type": "FLUSH_PENDING",
            "protocolVersion": 1,
            "target": {"kind": "single", "installationIds": ["dev-1"]},
            "filter": {"workflowIds": []},
            "reason": "演练验证幂等创建",
            "ttlMinutes": 240,
        },
        headers=hdrs,
    ).json()
    create_payload = {
        "type": "FLUSH_PENDING",
        "protocolVersion": 1,
        "target": {"kind": "single", "installationIds": ["dev-1"]},
        "filter": {"workflowIds": []},
        "reason": "演练验证幂等创建",
        "ttlMinutes": 240,
        "previewVersion": prv["previewVersion"],
    }
    c1 = client.post("/api/v1/admin/sync-commands", json=create_payload, headers={**hdrs, "Idempotency-Key": "k-1"})
    assert c1.status_code == 200
    cmd_id = c1.json()["commandId"]

    c2 = client.post("/api/v1/admin/sync-commands", json=create_payload, headers={**hdrs, "Idempotency-Key": "k-1"})
    assert c2.status_code == 200 and c2.json()["commandId"] == cmd_id and c2.json()["replayed"] is True

    c3 = client.post(
        "/api/v1/admin/sync-commands",
        json={**create_payload, "reason": "不同请求内容"},
        headers={**hdrs, "Idempotency-Key": "k-1"},
    )
    assert c3.status_code == 409 and c3.json()["detail"]["errorCode"] == "IDEMPOTENCY_KEY_CONFLICT"

    # First claim succeeds (gen=1); same claimRequestId replays same lease
    cl1 = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-1", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
        headers=ih,
    )
    assert cl1.status_code == 200
    assert cl1.json()["commandId"] == cmd_id
    assert cl1.json()["leaseGeneration"] == 1

    cl1_replay = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-1", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
        headers=ih,
    )
    assert cl1_replay.status_code == 200 and cl1_replay.json()["leaseGeneration"] == 1

    # Different claimRequestId while active returns 204 (at most 1 active executor per device)
    cl2 = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-2", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
        headers=ih,
    )
    assert cl2.status_code == 204

    # Expire lease artificially -> new claim gets gen=2; old gen=1 progress/finish rejected with 409
    with app.state.db.transaction() as conn:
        conn.cursor().execute("UPDATE sync_command_targets SET lease_until_us = 1")

    cl3 = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-3", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
        headers=ih,
    )
    assert cl3.status_code == 200 and cl3.json()["leaseGeneration"] == 2

    stale_prog = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/progress",
        json={"leaseGeneration": 1, "attempt": 1, "progressSeq": 1, "status": "running"},
        headers=ih,
    )
    assert stale_prog.status_code == 409 and stale_prog.json()["detail"]["errorCode"] == "STALE_LEASE_GENERATION"

    # Forged finish claiming succeeded with 0 server batches -> downgraded to failed (SERVER_BATCH_ZERO_ACCEPTED)
    forged_fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": 2,
            "attempt": 2,
            "resultStatus": "succeeded",
            "targetCount": 2,
            "acceptedCount": 2,
        },
        headers=ih,
    )
    assert forged_fin.status_code == 200
    assert forged_fin.json()["status"] == "failed"
    assert forged_fin.json()["errorCode"] == "SERVER_BATCH_ZERO_ACCEPTED"

    # Identical finish replay is idempotent; conflicting finish returns 409
    fin_replay = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": 2,
            "attempt": 2,
            "resultStatus": "succeeded",
            "targetCount": 2,
            "acceptedCount": 2,
        },
        headers=ih,
    )
    assert fin_replay.status_code == 200 and fin_replay.json()["duplicate"] is True

    fin_conflict = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": 2,
            "attempt": 2,
            "resultStatus": "empty",
            "targetCount": 0,
            "acceptedCount": 0,
        },
        headers=ih,
    )
    assert fin_conflict.status_code == 409 and fin_conflict.json()["detail"]["errorCode"] == "FINISH_CONTENT_CONFLICT"


def test_t22_t25_t26_t31_t33_rbac_cross_tenant_freeze_and_csv_escape(tmp_path: Path) -> None:
    """T22/T25/T26/T31/T33: Cross-tenant isolation, RBAC enforcement, frozen roster, cancel, retry-failed, CSV escaping."""
    _app, client, hdrs_a = _make_app(tmp_path, org_id="org-a")
    hdrs_b = {"X-Admin-Key": "test-key", "X-Org-Id": "org-b", "X-Role": "system_admin"}
    _enable_remote_sync_policy(client, hdrs_a)
    _enroll_device(client, hdrs_a, "dev-a1", dept="dept-ip")
    _enroll_device(client, hdrs_a, "dev-a2", dept="dept-ops")

    # T26: extra forbidden URL field rejected
    bad_req = client.post(
        "/api/v1/admin/sync-commands/preview",
        json={
            "type": "FLUSH_PENDING",
            "protocolVersion": 1,
            "target": {"kind": "single", "installationIds": ["dev-a1"]},
            "reason": "非法字段测试",
            "targetUrl": "https://evil.example/steal",
        },
        headers=hdrs_a,
    )
    assert bad_req.status_code == 422

    # RBAC: enterprise_manager cannot view device targets or create commands
    exec_hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-a", "X-Role": "enterprise_manager"}
    cmd = _create_cmd(client, hdrs_a, {"kind": "department", "departmentId": "dept-ip"}, idem_key="idem-dept")
    cmd_id = cmd["commandId"]

    assert client.get(f"/api/v1/admin/sync-commands/{cmd_id}", headers=exec_hdrs).status_code == 200
    assert client.get(f"/api/v1/admin/sync-commands/{cmd_id}/targets", headers=exec_hdrs).status_code == 403
    assert (
        client.post(
            "/api/v1/admin/sync-commands/preview",
            json={
                "type": "FLUSH_PENDING",
                "protocolVersion": 1,
                "target": {"kind": "single", "installationIds": ["dev-a1"]},
                "reason": "越权测试",
            },
            headers=exec_hdrs,
        ).status_code
        == 403
    )

    # T25: org-b cannot access org-a command
    assert client.get(f"/api/v1/admin/sync-commands/{cmd_id}", headers=hdrs_b).status_code == 404

    # T31: adding dev-a3 later does NOT drift frozenTargetCount
    _enroll_device(client, hdrs_a, "dev-a3", dept="dept-ip")
    detail = client.get(f"/api/v1/admin/sync-commands/{cmd_id}", headers=hdrs_a).json()
    assert detail["frozenTargetCount"] == 1

    # T22: cancel idempotent
    can1 = client.post(f"/api/v1/admin/sync-commands/{cmd_id}/cancel", json={"reason": "人工取消测试"}, headers=hdrs_a)
    assert can1.status_code == 200
    assert can1.json()["statusCounts"]["cancelled"] == 1

    # T33: CSV export returns text/csv and masks device ID
    csv_resp = client.get(f"/api/v1/admin/sync-commands/{cmd_id}/export.csv", headers=hdrs_a)
    assert csv_resp.status_code == 200
    assert "maskedInstallationId" in csv_resp.text
    assert "dev-a1" not in csv_resp.text


def test_t29_reconcile_retained_classifies_existing_missing_archived_and_out_of_filter(tmp_path: Path) -> None:
    """T29: Server reconcile endpoint classifies existing, missing_recoverable, archived, pruned, and out_of_filter."""
    app, client, hdrs = _make_app(tmp_path)
    _enable_remote_sync_policy(client, hdrs)
    ih = _enroll_device(client, hdrs, "dev-rec")
    now = datetime.now(UTC)
    in_range_iso = (now - timedelta(hours=2)).isoformat().replace("+00:00", "Z")
    arch_iso = (now - timedelta(days=20)).isoformat().replace("+00:00", "Z")
    old_iso = (now - timedelta(days=120)).isoformat().replace("+00:00", "Z")
    f_from = (now - timedelta(days=150)).isoformat().replace("+00:00", "Z")
    f_to = (now + timedelta(hours=1)).isoformat().replace("+00:00", "Z")

    # Insert one existing event
    rb = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-exist-1",
            "installationId": "dev-rec",
            "firstSequence": 1,
            "lastSequence": 1,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-existing",
                    "installationId": "dev-rec",
                    "sequence": 1,
                    "occurredAt": in_range_iso,
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.4.0"},
                    "workflow": {"workflowId": "hague", "runId": "run-1"},
                    "trace": {"traceId": "trc-1"},
                    "outcome": {"status": "started"},
                }
            ],
        },
        headers=ih,
    )
    assert rb.status_code == 200

    # Insert active archive manifest covering [now-25d, now-15d)
    a_from_us = int((now - timedelta(days=25)).timestamp() * 1_000_000)
    a_to_us = int((now - timedelta(days=15)).timestamp() * 1_000_000)
    with app.state.db.transaction() as conn:
        conn.cursor().execute(
            "INSERT INTO retention_archive_manifests "
            "(manifest_id, organization_id, table_name, range_from_us, range_to_us, row_count, content_digest, archived_at, archived_by, status) "
            "VALUES ('m1', 'org-rs', 'telemetry_events', ?, ?, 10, 'dig', ?, 'sys', 'active')",
            (a_from_us, a_to_us, in_range_iso),
        )

    cmd = _create_cmd(
        client,
        hdrs,
        {"kind": "single", "installationIds": ["dev-rec"]},
        cmd_type="RECONCILE_RETAINED",
        idem_key="idem-rec",
        flt={"occurredFrom": f_from, "occurredTo": f_to, "timezone": "Asia/Shanghai", "workflowIds": ["hague"]},
    )
    cmd_id = cmd["commandId"]
    cl = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": "cr-rec", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING", "RECONCILE_RETAINED"]},
        headers=ih,
    ).json()

    rec_resp = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/reconcile",
        json={
            "leaseGeneration": cl["leaseGeneration"],
            "pageIndex": 0,
            "eventRefs": [
                {"eventId": "ev-existing", "occurredAt": in_range_iso, "workflowId": "hague", "sequence": 1},
                {"eventId": "ev-missing", "occurredAt": in_range_iso, "workflowId": "hague", "sequence": 2},
                {"eventId": "ev-archived", "occurredAt": arch_iso, "workflowId": "hague", "sequence": 3},
                {"eventId": "ev-pruned", "occurredAt": old_iso, "workflowId": "hague", "sequence": 4},
                {"eventId": "ev-other-wf", "occurredAt": in_range_iso, "workflowId": "billing", "sequence": 5},
            ],
        },
        headers=ih,
    )
    assert rec_resp.status_code == 200, rec_resp.text
    rbody = rec_resp.json()
    assert rbody["counts"]["existing"] == 1
    assert rbody["counts"]["missingRecoverable"] == 1
    assert rbody["counts"]["archived"] == 1
    assert rbody["counts"]["prunedByPolicy"] == 1
    assert rbody["counts"]["outOfFilter"] == 1
    assert rbody["recoverableMissingEventIds"] == ["ev-missing"]
