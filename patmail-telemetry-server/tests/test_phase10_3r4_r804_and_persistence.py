"""Phase 10.3-R4 server tests:
- 9-event cross-version catalog scenario (current / old / activate + reclassify / idempotent replay)
- 20-case annuity 18/1/1 unified operation state transition & historical failure attempts
- Persistent catalog activation across FastAPI restart + rollback
- Tenant-scoped GET /api/v1/diagnostics/catalog & supportsCatalogQuarantine capability flag
"""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app


def _make_settings(tmp_path: Path, name: str = "r4.db") -> Settings:
    return Settings(
        database_url=f"sqlite:///{tmp_path / name}",
        environment="test",
        admin_api_key="test-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-r4-a",
    )


def _setup_client(
    settings: Settings, org_id: str = "org-r4-a", inst_id: str = "inst-r4-1"
) -> tuple[TestClient, dict[str, str], str]:
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "test-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": f"admin-{org_id}",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": inst_id,
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    return client, admin_headers, inst.json()["token"]


def _build_old_catalog(full_catalog: dict[str, Any]) -> dict[str, Any]:
    old = copy.deepcopy(full_catalog)
    old["catalogVersion"] = "10.3r1-old"
    old["workflows"] = [w for w in old["workflows"] if w["workflowId"] not in {"patent-annuity-verification", "qihu360Workspace"}]
    old["metrics"] = {
        k: v
        for k, v in old["metrics"].items()
        if not k.startswith("patent-annuity-verification::") and not k.startswith("qihu360Workspace::")
    }
    old["contentDigest"] = compute_catalog_digest(old)
    return old


def _nine_events(inst_id: str) -> list[dict[str, Any]]:
    specs = [
        ("patent-annuity-verification", "annuity_verified", "checked_record", 2, "anop_9ev_1"),
        ("qihu360Workspace", "proposal_submitted", "proposal_case", 1, "q360p_9ev_1"),
        ("qihu360Workspace", "document_forwarded", "transfer_notice", 1, "q360t_9ev_1"),
    ]
    events: list[dict[str, Any]] = []
    seq = 1
    for idx, (wf_id, metric_id, unit, mv, op_id) in enumerate(specs, start=1):
        run_id = f"run-9ev-{idx}"
        trc_id = f"trc-9ev-{idx}"
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-9-{seq}",
                "installationId": inst_id,
                "sequence": seq,
                "occurredAt": f"2026-12-26T04:00:0{seq}Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": wf_id, "runId": run_id},
                "trace": {"traceId": trc_id},
                "outcome": {"status": "started"},
            }
        )
        seq += 1
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-9-{seq}",
                "installationId": inst_id,
                "sequence": seq,
                "occurredAt": f"2026-12-26T04:00:0{seq}Z",
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": wf_id, "runId": run_id},
                "trace": {"traceId": trc_id},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": metric_id,
                    "businessUnit": unit,
                    "measurementVersion": mv,
                    "operationId": op_id,
                    "businessItemId": op_id,
                },
            }
        )
        seq += 1
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-9-{seq}",
                "installationId": inst_id,
                "sequence": seq,
                "occurredAt": f"2026-12-26T04:00:0{seq}Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": wf_id, "runId": run_id},
                "trace": {"traceId": trc_id},
                "outcome": {"status": "success", "durationMs": 500},
            }
        )
        seq += 1
    return events


def test_r802_nine_event_matrix_and_persistent_catalog_restart(tmp_path: Path) -> None:
    settings = _make_settings(tmp_path, "r4_nine.db")
    client, admin_headers, tok = _setup_client(settings)

    cfg = client.get("/api/v1/telemetry/config").json()
    assert cfg["supportsCatalogQuarantine"] is True
    full_catalog = client.get("/api/v1/measurement-catalog", headers=admin_headers).json()["catalog"]
    old_catalog = _build_old_catalog(full_catalog)

    # Activate old catalog and persist it across restart
    act_old = client.post("/api/v1/measurement-catalog/activate", json=old_catalog, headers=admin_headers)
    assert act_old.status_code == 200

    # Restart FastAPI -> MUST still have old_catalog active (NOT silently reverted to bundled file!)
    restarted_old = TestClient(create_app(settings))
    cfg_old = restarted_old.get("/api/v1/telemetry/config").json()
    assert cfg_old["catalogVersion"] == "10.3r1-old"
    assert cfg_old["catalogDigest"] == old_catalog["contentDigest"]

    # Send 9 events with NEW catalog identity against OLD catalog server
    events = _nine_events("inst-r4-1")
    batch = {
        "protocolVersion": 1,
        "batchId": "batch-9ev-old",
        "installationId": "inst-r4-1",
        "firstSequence": 1,
        "lastSequence": 9,
        "catalogSchemaVersion": full_catalog["schemaVersion"],
        "catalogVersion": full_catalog["catalogVersion"],
        "catalogDigest": full_catalog["contentDigest"],
        "extensionVersion": "2.0.0",
        "events": events,
    }
    res_old = restarted_old.post(
        "/api/v1/telemetry/events/batch",
        json=batch,
        headers={"Authorization": f"Bearer {tok}"},
    )
    assert res_old.status_code == 200
    body_old = res_old.json()
    assert len(body_old["acceptedEventIds"]) == 9
    assert len(body_old["quarantinedEventIds"]) == 3
    assert len(body_old["rejectedEvents"]) == 0
    assert body_old["serverCatalogVersion"] == "10.3r1-old"

    ov_before = restarted_old.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov_before["verifiedItems"] == 0

    diag_before = restarted_old.get("/api/v1/diagnostics/catalog", headers=admin_headers).json()
    assert diag_before["pendingReclassificationCount"] == 3
    assert diag_before["oldestQuarantinedAt"] is not None

    # Tenant isolation: org-r4-b MUST see 0 pending events from org-r4-a
    admin_b = {**admin_headers, "X-Org-Id": "org-r4-b", "X-Actor-Id": "admin-b"}
    diag_b = restarted_old.get("/api/v1/diagnostics/catalog", headers=admin_b).json()
    assert diag_b["pendingReclassificationCount"] == 0

    # Activate new catalog -> persist -> restart FastAPI -> confirm STILL new catalog!
    assert restarted_old.post("/api/v1/measurement-catalog/activate", json=full_catalog, headers=admin_headers).status_code == 200
    restarted_new = TestClient(create_app(settings))
    cfg_new = restarted_new.get("/api/v1/telemetry/config").json()
    assert cfg_new["catalogDigest"] == full_catalog["contentDigest"]

    # Reclassify -> promotes exactly 3 items
    rec1 = restarted_new.post("/api/v1/measurements/reclassify", headers=admin_headers).json()
    assert rec1["promoted"] == 3
    ov_after = restarted_new.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov_after["verifiedItems"] == 3
    assert restarted_new.get("/api/v1/reconciliation", headers=admin_headers).json()["consistent"] is True

    # Idempotent replay of reclassify & batch -> ZERO double counting!
    rec2 = restarted_new.post("/api/v1/measurements/reclassify", headers=admin_headers).json()
    assert rec2["promoted"] == 0
    replay = restarted_new.post(
        "/api/v1/telemetry/events/batch",
        json=batch,
        headers={"Authorization": f"Bearer {tok}"},
    ).json()
    assert len(replay["duplicateEventIds"]) == 9
    assert restarted_new.get("/api/v1/metrics/overview", headers=admin_headers).json()["verifiedItems"] == 3


def test_r804_annuity_20_case_multi_round_18_1_1_reconciliation(tmp_path: Path) -> None:
    settings = _make_settings(tmp_path, "r4_annuity_1811.db")
    client, admin_headers, tok = _setup_client(settings, inst_id="inst-an-1811")
    full_catalog = client.get("/api/v1/measurement-catalog", headers=admin_headers).json()["catalog"]

    # Round 1: 12 verified (3 also risk_detected), 3 pending (unknown), 2 failed
    events: list[dict[str, Any]] = []
    seq = 1

    def add_item(op_id: str, kind: str, metric_id: str = "annuity_verified", unit: str = "checked_record", mv: int = 2) -> None:
        nonlocal seq
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"an-ev-{seq}",
                "installationId": "inst-an-1811",
                "sequence": seq,
                "occurredAt": f"2026-12-26T05:00:{seq:02d}Z",
                "eventType": f"business.item.{kind}",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": "run-an-r1" if seq <= 20 else "run-an-r2"},
                "trace": {"traceId": "trc-an-1811"},
                "outcome": {
                    "status": "success" if kind == "verified" else kind,
                    "certainty": "confirmed" if kind in {"verified", "failed"} else "unconfirmed",
                },
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": metric_id,
                    "businessUnit": unit,
                    "measurementVersion": mv,
                    "operationId": op_id,
                    "businessItemId": op_id,
                },
            }
        )
        seq += 1

    for i in range(1, 13):
        add_item(f"anop_{i:02d}", "verified")
        if i <= 3:
            add_item(f"anrk_{i:02d}", "verified", metric_id="annuity_risk_detected", unit="risk_detected", mv=1)
    for i in range(13, 16):
        add_item(f"anop_{i:02d}", "unknown")
    for i in range(16, 18):
        add_item(f"anop_{i:02d}", "failed")

    # Round 2: 2 pending (13,14) -> verified; 1 failed (16) -> verified; 3 unprocessed (18,19,20) -> verified
    for i in (13, 14, 16, 18, 19, 20):
        add_item(f"anop_{i:02d}", "verified")

    res = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "batch-an-1811",
            "installationId": "inst-an-1811",
            "firstSequence": 1,
            "lastSequence": len(events),
            "catalogSchemaVersion": full_catalog["schemaVersion"],
            "catalogVersion": full_catalog["catalogVersion"],
            "catalogDigest": full_catalog["contentDigest"],
            "extensionVersion": "2.0.0",
            "events": events,
        },
        headers={"Authorization": f"Bearer {tok}"},
    )
    assert res.status_code == 200
    assert len(res.json()["acceptedEventIds"]) == len(events)
    assert len(res.json()["rejectedEvents"]) == 0

    ov = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    an_v = next(
        u for u in ov["volumeByUnit"] if u["workflowId"] == "patent-annuity-verification" and u["metricId"] == "annuity_verified"
    )
    an_r = next(
        u
        for u in ov["volumeByUnit"]
        if u["workflowId"] == "patent-annuity-verification" and u["metricId"] == "annuity_risk_detected"
    )

    assert an_v["verified"] == 18
    assert an_v["unknown"] == 1
    assert an_v["failed"] == 1
    assert an_r["verified"] == 3

    # Verify historical failure attempt on anop_16 is preserved in DB!
    with client.app.state.db.transaction() as conn:  # type: ignore[attr-defined]
        cur = conn.cursor()
        cur.execute(
            client.app.state.db.adapt_sql(  # type: ignore[attr-defined]
                "SELECT effective_outcome, attempt_count, failure_attempt_count FROM business_operation_states "
                "WHERE operation_id = ? AND metric_id = ?"
            ),
            ("anop_16", "annuity_verified"),
        )
        row = cur.fetchone()
    assert row is not None
    assert row["effective_outcome"] == "verified"
    assert int(row["attempt_count"]) == 2
    assert int(row["failure_attempt_count"]) == 1

    assert client.get("/api/v1/reconciliation", headers=admin_headers).json()["consistent"] is True
