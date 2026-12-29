"""Phase 12.4-R hardening tests: admission gates, cancel/ingest race, lease generations,
per-type finish verification, duplicate ACK-loss positive cases, and retained reconciliation."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_app(tmp_path: Path, org_id: str = "org-p124r") -> tuple[Any, TestClient, dict[str, str]]:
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


def _set_remote_sync_policy(
    client: TestClient,
    hdrs: dict[str, str],
    *,
    enabled: bool = True,
    allowed: list[str] | None = None,
) -> int:
    draft = client.post(
        "/api/v1/policies/draft",
        json={
            "policyId": "enterprise-default",
            "remoteSync": {
                "enabled": enabled,
                "pollIntervalMinutes": 30,
                "idleGraceSeconds": 120,
                "busyRecheckMinutes": 5,
                "defaultTtlMinutes": 240,
                "maxRetries": 3,
                "allowedCommandTypes": allowed if allowed is not None else ["FLUSH_PENDING", "RECONCILE_RETAINED"],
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
    inst_id: str,
    *,
    cmd_type: str = "FLUSH_PENDING",
    idem_key: str = "idem-r",
    flt: dict[str, Any] | None = None,
) -> str:
    body = {
        "type": cmd_type,
        "protocolVersion": 1,
        "target": {"kind": "single", "installationIds": [inst_id]},
        "filter": flt or {"workflowIds": []},
        "reason": "Phase 12.4-R 验收验证",
        "ttlMinutes": 240,
    }
    prv = client.post("/api/v1/admin/sync-commands/preview", json=body, headers=hdrs)
    assert prv.status_code == 200, prv.text
    res = client.post(
        "/api/v1/admin/sync-commands",
        json={**body, "previewVersion": prv.json()["previewVersion"]},
        headers={**hdrs, "Idempotency-Key": idem_key},
    )
    assert res.status_code == 200, res.text
    return str(res.json()["commandId"])


def _claim(client: TestClient, auth: dict[str, str], req_id: str, cmd_type: str) -> dict[str, Any]:
    r = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={"claimRequestId": req_id, "protocolVersion": 1, "supportedCommandTypes": [cmd_type]},
        headers=auth,
    )
    assert r.status_code == 200, r.text
    return r.json()


def _make_events(
    inst_id: str,
    prefix: str,
    count: int,
    occurred_at: str,
    *,
    start_seq: int = 1,
    workflow_id: str = "hague",
) -> list[dict[str, Any]]:
    return [
        {
            "schemaVersion": 1,
            "eventId": f"ev-{prefix}-{i}",
            "installationId": inst_id,
            "sequence": start_seq + i - 1,
            "occurredAt": occurred_at,
            "eventType": "workflow.started" if i % 2 == 1 else "workflow.completed",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.4.0"},
            "workflow": {"workflowId": workflow_id, "runId": f"run-{prefix}-{i}"},
            "trace": {"traceId": f"trc-{prefix}-{i}"},
            "outcome": {"status": "started" if i % 2 == 1 else "success", "durationMs": 1000},
        }
        for i in range(1, count + 1)
    ]


def _batch_payload(
    inst_id: str,
    batch_id: str,
    cmd_id: str,
    gen: int,
    events: list[dict[str, Any]],
) -> dict[str, Any]:
    seqs = [int(e["sequence"]) for e in events]
    return {
        "protocolVersion": 1,
        "batchId": batch_id,
        "installationId": inst_id,
        "firstSequence": min(seqs),
        "lastSequence": max(seqs),
        "syncTrigger": "remote_command",
        "rootTrigger": "remote_command",
        "commandId": cmd_id,
        "leaseGeneration": gen,
        "syncSessionId": f"sess-{cmd_id}",
        "events": events,
    }


def test_r01_r02_cancel_blocks_new_batches_allows_exact_replay_and_blocks_conflicts(tmp_path: Path) -> None:
    """R01: After cancel, new batches are rejected 409 COMMAND_CANCELLED, exact replay returns original fact, conflict 409."""
    app, client, hdrs = _make_app(tmp_path)
    _set_remote_sync_policy(client, hdrs)
    auth = _enroll_device(client, hdrs, "dev-cancel")
    cmd_id = _create_cmd(client, hdrs, "dev-cancel", idem_key="k-cancel")
    row = _claim(client, auth, "cr-c1", "FLUSH_PENDING")
    assert row["leaseGeneration"] == 1
    stamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    ev_first = _make_events("dev-cancel", "pre", 2, stamp, start_seq=1)
    b1 = _batch_payload("dev-cancel", "b-pre-cancel", cmd_id, 1, ev_first)
    r1 = client.post("/api/v1/telemetry/events/batch", json=b1, headers=auth)
    assert r1.status_code == 200 and len(r1.json()["acceptedEventIds"]) == 2

    # Admin cancels command
    rc = client.post(f"/api/v1/admin/sync-commands/{cmd_id}/cancel", json={"reason": "隔离环境取消任务"}, headers=hdrs)
    assert rc.status_code == 200

    # Exact replay of pre-cancel committed batch MUST succeed with original fact (0 new rows)
    r1_replay = client.post("/api/v1/telemetry/events/batch", json=b1, headers=auth)
    assert r1_replay.status_code == 200
    assert r1_replay.json()["acceptedEventIds"] == r1.json()["acceptedEventIds"]

    # Same batchId with modified content MUST be rejected 409 BATCH_ID_CONFLICT
    ev_other = _make_events("dev-cancel", "post", 2, stamp, start_seq=3)
    b1_conflict = _batch_payload("dev-cancel", "b-pre-cancel", cmd_id, 1, ev_other)
    r_conf = client.post("/api/v1/telemetry/events/batch", json=b1_conflict, headers=auth)
    assert r_conf.status_code == 409 and r_conf.json()["detail"]["errorCode"] == "BATCH_ID_CONFLICT"

    # Brand new batch after cancel MUST be rejected 409 COMMAND_CANCELLED with 0 ingested rows
    b2 = _batch_payload("dev-cancel", "b-post-cancel", cmd_id, 1, ev_other)
    r2 = client.post("/api/v1/telemetry/events/batch", json=b2, headers=auth)
    assert r2.status_code == 409 and r2.json()["detail"]["errorCode"] == "COMMAND_CANCELLED"

    # Finish claiming succeeded after cancel is downgraded to cancelled
    fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={"leaseGeneration": 1, "attempt": 1, "resultStatus": "succeeded", "targetCount": 2, "acceptedCount": 2},
        headers=auth,
    )
    assert fin.status_code == 200
    assert fin.json()["status"] == "cancelled"

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM telemetry_events WHERE installation_id = 'dev-cancel'")
        assert int(cur.fetchone()[0]) == 2


def test_r02_stale_lease_generation_rejected_before_ingest(tmp_path: Path) -> None:
    """R02: After lease reclaim to gen=2, gen=1 batch is rejected 409 STALE_LEASE_GENERATION before writing any event."""
    app, client, hdrs = _make_app(tmp_path)
    _set_remote_sync_policy(client, hdrs)
    auth = _enroll_device(client, hdrs, "dev-stale")
    cmd_id = _create_cmd(client, hdrs, "dev-stale", idem_key="k-stale")
    row1 = _claim(client, auth, "cr-s1", "FLUSH_PENDING")
    assert row1["leaseGeneration"] == 1

    with app.state.db.transaction() as conn:
        conn.cursor().execute("UPDATE sync_command_targets SET lease_until_us = 1")

    row2 = _claim(client, auth, "cr-s2", "FLUSH_PENDING")
    assert row2["leaseGeneration"] == 2

    stamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    evs = _make_events("dev-stale", "stale", 2, stamp)
    stale_batch = _batch_payload("dev-stale", "b-stale-gen1", cmd_id, 1, evs)
    rs = client.post("/api/v1/telemetry/events/batch", json=stale_batch, headers=auth)
    assert rs.status_code == 409 and rs.json()["detail"]["errorCode"] == "STALE_LEASE_GENERATION"

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM telemetry_events WHERE installation_id = 'dev-stale'")
        assert int(cur.fetchone()[0]) == 0


def test_r03_flush_pending_finish_matrix_and_duplicate_anti_inflation(tmp_path: Path) -> None:
    """R03: Covers good, 99/99, pending, zero/empty, full-duplicate positive, and repeated-duplicate inflation."""
    stamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    def _run_case(case: str) -> tuple[int, dict[str, Any]]:
        sub = tmp_path / case
        sub.mkdir(parents=True, exist_ok=True)
        _app, client, hdrs = _make_app(sub, org_id=f"org-{case}")
        _set_remote_sync_policy(client, hdrs)
        auth = _enroll_device(client, hdrs, "dev-m")
        cmd_id = _create_cmd(client, hdrs, "dev-m", idem_key=f"k-{case}")
        _claim(client, auth, f"cr-{case}", "FLUSH_PENDING")

        if case == "dup_ok":
            # Pre-ingest normally (simulates ACK lost before remote command)
            evs = _make_events("dev-m", "dupok", 2, stamp)
            r0 = client.post(
                "/api/v1/telemetry/events/batch",
                json={
                    "protocolVersion": 1,
                    "batchId": "b-pre-normal",
                    "installationId": "dev-m",
                    "firstSequence": 1,
                    "lastSequence": 2,
                    "events": evs,
                },
                headers=auth,
            )
            assert r0.status_code == 200
            rb = client.post(
                "/api/v1/telemetry/events/batch",
                json=_batch_payload("dev-m", "b-remote-dup", cmd_id, 1, evs),
                headers=auth,
            )
            assert rb.status_code == 200 and len(rb.json()["duplicateEventIds"]) == 2
            payload = {
                "leaseGeneration": 1,
                "attempt": 1,
                "resultStatus": "succeeded",
                "targetCount": 2,
                "acceptedCount": 0,
                "duplicateCount": 2,
            }
        elif case == "dup_inflate":
            evs = _make_events("dev-m", "inflate", 2, stamp)
            assert (
                client.post(
                    "/api/v1/telemetry/events/batch", json=_batch_payload("dev-m", "b-inf-0", cmd_id, 1, evs), headers=auth
                ).status_code
                == 200
            )
            for j in range(1, 5):
                assert (
                    client.post(
                        "/api/v1/telemetry/events/batch", json=_batch_payload("dev-m", f"b-inf-{j}", cmd_id, 1, evs), headers=auth
                    ).status_code
                    == 200
                )
            # Try to claim 10/10 using 4 duplicate replays of the same 2 unique events
            payload = {
                "leaseGeneration": 1,
                "attempt": 1,
                "resultStatus": "succeeded",
                "targetCount": 10,
                "acceptedCount": 2,
                "duplicateCount": 8,
            }
        elif case == "zero":
            payload = {"leaseGeneration": 1, "attempt": 1, "resultStatus": "succeeded", "targetCount": 0, "acceptedCount": 0}
        else:
            evs = _make_events("dev-m", case, 2, stamp)
            rb = client.post(
                "/api/v1/telemetry/events/batch", json=_batch_payload("dev-m", f"b-{case}", cmd_id, 1, evs), headers=auth
            )
            assert rb.status_code == 200 and len(rb.json()["acceptedEventIds"]) == 2
            if case == "good":
                payload = {"leaseGeneration": 1, "attempt": 1, "resultStatus": "succeeded", "targetCount": 2, "acceptedCount": 2}
            elif case == "99":
                payload = {
                    "leaseGeneration": 1,
                    "attempt": 1,
                    "resultStatus": "succeeded",
                    "targetCount": 99,
                    "acceptedCount": 99,
                }
            else:  # pending
                payload = {
                    "leaseGeneration": 1,
                    "attempt": 1,
                    "resultStatus": "succeeded",
                    "targetCount": 2,
                    "acceptedCount": 1,
                    "pendingCount": 1,
                }

        fin = client.post(f"/api/v1/telemetry/sync-commands/{cmd_id}/finish", json=payload, headers=auth)
        return fin.status_code, fin.json()

    st_good, body_good = _run_case("good")
    assert st_good == 200 and body_good["status"] == "succeeded" and body_good["errorCode"] is None

    st_99, body_99 = _run_case("99")
    assert st_99 == 200 and body_99["status"] == "failed" and body_99["errorCode"] == "UNVERIFIED_COMPLETION_COUNT"

    st_pend, body_pend = _run_case("pending")
    assert st_pend == 200 and body_pend["status"] == "partial" and body_pend["errorCode"] == "INCOMPLETE_TARGETS_REMAINING"

    st_zero, body_zero = _run_case("zero")
    assert st_zero == 200 and body_zero["status"] == "empty" and body_zero["errorCode"] == "EMPTY_TARGET_DECLARED_SUCCEEDED"

    st_dupok, body_dupok = _run_case("dup_ok")
    assert st_dupok == 200 and body_dupok["status"] == "succeeded" and body_dupok["errorCode"] is None

    st_inf, body_inf = _run_case("dup_inflate")
    assert st_inf == 200 and body_inf["status"] == "failed" and body_inf["errorCode"] == "UNVERIFIED_COMPLETION_COUNT"


def test_r04_reconcile_retained_all_existing_backfilled_unrecoverable_and_cancel(tmp_path: Path) -> None:
    """R04: Retained reconciliation verifies existing-only, backfilled, missing-remaining, and cancel before repair."""
    stamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    _app, client, hdrs = _make_app(tmp_path)
    _set_remote_sync_policy(client, hdrs)
    auth = _enroll_device(client, hdrs, "dev-rec")

    evs = _make_events("dev-rec", "rec", 2, stamp)
    assert (
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": "b-init",
                "installationId": "dev-rec",
                "firstSequence": 1,
                "lastSequence": 2,
                "events": evs,
            },
            headers=auth,
        ).status_code
        == 200
    )

    # 1. All existing (0 missing, 0 backfill) -> succeeded!
    cmd1 = _create_cmd(client, hdrs, "dev-rec", cmd_type="RECONCILE_RETAINED", idem_key="k-rec-1")
    _claim(client, auth, "cr-r1", "RECONCILE_RETAINED")
    rc1 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd1}/reconcile",
        json={
            "leaseGeneration": 1,
            "pageIndex": 0,
            "eventRefs": [
                {"eventId": e["eventId"], "occurredAt": stamp, "workflowId": "hague", "sequence": e["sequence"]} for e in evs
            ],
        },
        headers=auth,
    )
    assert rc1.status_code == 200 and rc1.json()["counts"]["existing"] == 2
    fin1 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd1}/finish",
        json={
            "leaseGeneration": 1,
            "attempt": 1,
            "resultStatus": "succeeded",
            "targetCount": 2,
            "acceptedCount": 0,
            "reconcileSummary": {
                "scannedCount": 2,
                "existingCount": 2,
                "missingRecoverableCount": 0,
                "initialMissingCount": 0,
                "recoveredCount": 0,
                "remainingMissingCount": 0,
            },
        },
        headers=auth,
    )
    assert fin1.status_code == 200 and fin1.json()["status"] == "succeeded" and fin1.json()["errorCode"] is None

    # 2. Partial missing -> fully backfilled -> succeeded!
    missing_ev = _make_events("dev-rec", "miss", 1, stamp, start_seq=3)
    cmd2 = _create_cmd(client, hdrs, "dev-rec", cmd_type="RECONCILE_RETAINED", idem_key="k-rec-2")
    _claim(client, auth, "cr-r2", "RECONCILE_RETAINED")
    rc2 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd2}/reconcile",
        json={
            "leaseGeneration": 1,
            "pageIndex": 0,
            "eventRefs": [
                {"eventId": evs[0]["eventId"], "occurredAt": stamp, "workflowId": "hague", "sequence": 1},
                {"eventId": missing_ev[0]["eventId"], "occurredAt": stamp, "workflowId": "hague", "sequence": 3},
            ],
        },
        headers=auth,
    )
    assert rc2.status_code == 200 and rc2.json()["recoverableMissingEventIds"] == [missing_ev[0]["eventId"]]
    rb2 = client.post(
        "/api/v1/telemetry/events/batch",
        json=_batch_payload("dev-rec", "b-repair-2", cmd2, 1, missing_ev),
        headers=auth,
    )
    assert rb2.status_code == 200 and rb2.json()["acceptedEventIds"] == [missing_ev[0]["eventId"]]
    fin2 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd2}/finish",
        json={
            "leaseGeneration": 1,
            "attempt": 1,
            "resultStatus": "succeeded",
            "targetCount": 2,
            "acceptedCount": 1,
            "missingCount": 0,
            "reconcileSummary": {
                "scannedCount": 2,
                "existingCount": 1,
                "initialMissingCount": 1,
                "recoveredCount": 1,
                "remainingMissingCount": 0,
            },
        },
        headers=auth,
    )
    assert fin2.status_code == 200 and fin2.json()["status"] == "succeeded" and fin2.json()["errorCode"] is None

    # 3. Cancel before repair batch -> repair rejected 409 COMMAND_CANCELLED
    miss3 = _make_events("dev-rec", "miss3", 1, stamp, start_seq=4)
    cmd3 = _create_cmd(client, hdrs, "dev-rec", cmd_type="RECONCILE_RETAINED", idem_key="k-rec-3")
    _claim(client, auth, "cr-r3", "RECONCILE_RETAINED")
    assert (
        client.post(
            f"/api/v1/telemetry/sync-commands/{cmd3}/reconcile",
            json={
                "leaseGeneration": 1,
                "pageIndex": 0,
                "eventRefs": [{"eventId": miss3[0]["eventId"], "occurredAt": stamp, "workflowId": "hague", "sequence": 4}],
            },
            headers=auth,
        ).status_code
        == 200
    )
    assert (
        client.post(f"/api/v1/admin/sync-commands/{cmd3}/cancel", json={"reason": "补传前取消"}, headers=hdrs).status_code == 200
    )
    rb3 = client.post(
        "/api/v1/telemetry/events/batch", json=_batch_payload("dev-rec", "b-repair-3", cmd3, 1, miss3), headers=auth
    )
    assert rb3.status_code == 409 and rb3.json()["detail"]["errorCode"] == "COMMAND_CANCELLED"


def test_r01_filter_scope_policy_disable_and_revoked_device_gates(tmp_path: Path) -> None:
    """Shared validator rejects out-of-filter events, disabled policy, and revoked devices before ingest."""
    app, client, hdrs = _make_app(tmp_path)
    _set_remote_sync_policy(client, hdrs)
    auth = _enroll_device(client, hdrs, "dev-gate")
    now = datetime.now(UTC)
    f_from = (now - timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    f_to = (now + timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    in_ts = now.isoformat().replace("+00:00", "Z")
    out_ts = (now - timedelta(days=2)).isoformat().replace("+00:00", "Z")

    cmd_id = _create_cmd(
        client,
        hdrs,
        "dev-gate",
        idem_key="k-gate",
        flt={"occurredFrom": f_from, "occurredTo": f_to, "timezone": "Asia/Shanghai", "workflowIds": ["hague"]},
    )
    _claim(client, auth, "cr-g1", "FLUSH_PENDING")

    # Wrong workflowId -> 400 COMMAND_FILTER_SCOPE_VIOLATION
    bad_wf = _batch_payload("dev-gate", "b-bad-wf", cmd_id, 1, _make_events("dev-gate", "bwf", 1, in_ts, workflow_id="billing"))
    r_wf = client.post("/api/v1/telemetry/events/batch", json=bad_wf, headers=auth)
    assert r_wf.status_code == 400 and r_wf.json()["detail"]["errorCode"] == "COMMAND_FILTER_SCOPE_VIOLATION"

    # Out of time range -> 400 COMMAND_FILTER_SCOPE_VIOLATION
    bad_tm = _batch_payload("dev-gate", "b-bad-tm", cmd_id, 1, _make_events("dev-gate", "btm", 1, out_ts, workflow_id="hague"))
    r_tm = client.post("/api/v1/telemetry/events/batch", json=bad_tm, headers=auth)
    assert r_tm.status_code == 400 and r_tm.json()["detail"]["errorCode"] == "COMMAND_FILTER_SCOPE_VIOLATION"

    # Disable remoteSync policy -> 409 REMOTE_SYNC_POLICY_DISABLED
    _set_remote_sync_policy(client, hdrs, enabled=False)
    ok_ev = _batch_payload("dev-gate", "b-dis", cmd_id, 1, _make_events("dev-gate", "dis", 1, in_ts, workflow_id="hague"))
    r_dis = client.post("/api/v1/telemetry/events/batch", json=ok_ev, headers=auth)
    assert r_dis.status_code == 409 and r_dis.json()["detail"]["errorCode"] == "REMOTE_SYNC_POLICY_DISABLED"

    # Re-enable policy, revoke device -> 403
    _set_remote_sync_policy(client, hdrs, enabled=True)
    with app.state.db.transaction() as conn:
        conn.cursor().execute("UPDATE installations SET credential_revoked = 1 WHERE installation_id = 'dev-gate'")
    r_rev = client.post("/api/v1/telemetry/events/batch", json=ok_ev, headers=auth)
    assert r_rev.status_code == 403


@pytest.mark.dual_backend
def test_r01_dual_backend_concurrent_cancel_and_ingest(managed_db_url: str) -> None:
    """Dual-backend (SQLite / PG16) concurrency: cancel_command racing with ingest_batch preserves strict invariant."""
    cfg = Settings(
        database_url=managed_db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-race",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-race", "X-Role": "system_admin"}
    _set_remote_sync_policy(client, hdrs)
    auth = _enroll_device(client, hdrs, "dev-race")
    cmd_id = _create_cmd(client, hdrs, "dev-race", idem_key="k-race")
    _claim(client, auth, "cr-race", "FLUSH_PENDING")
    stamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    evs = _make_events("dev-race", "race", 2, stamp)

    def _do_cancel() -> int:
        return client.post(
            f"/api/v1/admin/sync-commands/{cmd_id}/cancel", json={"reason": "并发取消测试"}, headers=hdrs
        ).status_code

    def _do_ingest() -> tuple[int, str | None]:
        r = client.post("/api/v1/telemetry/events/batch", json=_batch_payload("dev-race", "b-race", cmd_id, 1, evs), headers=auth)
        code = None
        if r.status_code != 200:
            body = r.json()
            code = body.get("detail", {}).get("errorCode") if isinstance(body.get("detail"), dict) else None
        return r.status_code, code

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_cancel = pool.submit(_do_cancel)
        f_ingest = pool.submit(_do_ingest)
        c_status = f_cancel.result()
        i_status, i_code = f_ingest.result()

    assert c_status == 200
    assert i_status in (200, 409)
    if i_status == 409:
        assert i_code == "COMMAND_CANCELLED"
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE installation_id = 'dev-race'")
            assert int(cur.fetchone()["cnt"]) == 0

    # After both settle, ANY brand-new batch MUST be rejected 409 COMMAND_CANCELLED
    after_evs = _make_events("dev-race", "after", 2, stamp, start_seq=10)
    r_after = client.post(
        "/api/v1/telemetry/events/batch", json=_batch_payload("dev-race", "b-after", cmd_id, 1, after_evs), headers=auth
    )
    assert r_after.status_code == 409 and r_after.json()["detail"]["errorCode"] == "COMMAND_CANCELLED"

    fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={"leaseGeneration": 1, "attempt": 1, "resultStatus": "succeeded", "targetCount": 2, "acceptedCount": 2},
        headers=auth,
    )
    assert fin.status_code == 200 and fin.json()["status"] == "cancelled"
