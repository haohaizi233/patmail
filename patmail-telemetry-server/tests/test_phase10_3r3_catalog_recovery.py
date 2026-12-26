"""Phase 10.3-R3 tests: Catalog v2, legacy 360 identity, cross-version quarantine & recovery."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import TrustedMeasurementCatalog, compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_app(db_url: str) -> tuple[TestClient, dict[str, str], str]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="test-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-r3",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "test-admin-key",
        "X-Org-Id": "org-r3",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-r3",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-a"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-r3-01",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.1.0",
        },
    )
    assert inst.status_code == 200
    return client, admin_headers, inst.json()["token"]


def _ev(
    event_id: str,
    seq: int,
    wf_id: str,
    *,
    event_type: str = "business.item.verified",
    run_id: str = "run-r3-1",
    item_count: Any = 1,
    metric_id: str | None = None,
    unit: str | None = None,
    mv: int = 1,
    op_id: str | None = None,
    extra_attrs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    attrs: dict[str, Any] = {"measurementVersion": mv}
    if metric_id is not None:
        attrs["metricId"] = metric_id
    if unit is not None:
        attrs["businessUnit"] = unit
    if op_id is not None:
        attrs["operationId"] = op_id
    if extra_attrs:
        attrs.update(extra_attrs)
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-r3-01",
        "sequence": seq,
        "occurredAt": "2026-12-25T04:00:00Z",
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.1.0"},
        "workflow": {"workflowId": wf_id, "categoryId": "quality-inspection", "runId": run_id, "attemptId": "att-1"},
        "trace": {"traceId": f"trc-{run_id}"},
        "outcome": {"status": "success" if "verified" in event_type else "started", "certainty": "confirmed"},
        "metrics": {"itemCount": item_count} if event_type.startswith("business.item.") else None,
        "attributes": attrs if event_type.startswith("business.item.") else None,
    }


def _old_catalog_without_annuity_and_workspace(current_catalog: dict[str, Any]) -> dict[str, Any]:
    old = copy.deepcopy(current_catalog)
    old["catalogVersion"] = "10.3r1-legacy"
    old["workflows"] = [w for w in old["workflows"] if w["workflowId"] not in {"patent-annuity-verification", "qihu360Workspace"}]
    old["metrics"] = {
        k: v
        for k, v in old["metrics"].items()
        if not k.startswith("patent-annuity-verification::") and not k.startswith("qihu360Workspace::")
    }
    old["compatibility"]["legacyWorkflows"] = {}
    old["contentDigest"] = compute_catalog_digest(old)
    return old


def test_r701_annuity_360_and_legacy_aliases_accepted(managed_db_url: str) -> None:
    client, admin_headers, inst_tok = _make_app(managed_db_url)
    cfg = client.get("/api/v1/telemetry/config").json()
    assert cfg["catalogSchemaVersion"] == 2
    assert cfg["workflowCount"] == 21
    assert cfg["legacyWorkflowCount"] >= 2

    batch = {
        "protocolVersion": 1,
        "batchId": "b-r701-1",
        "installationId": "inst-r3-01",
        "firstSequence": 1,
        "lastSequence": 8,
        "catalogSchemaVersion": cfg["catalogSchemaVersion"],
        "catalogVersion": cfg["catalogVersion"],
        "catalogDigest": cfg["catalogDigest"],
        "events": [
            _ev("e-an-s", 1, "patent-annuity-verification", event_type="workflow.started", run_id="run-an-1"),
            _ev(
                "e-an-1",
                2,
                "patent-annuity-verification",
                run_id="run-an-1",
                metric_id="annuity_verified",
                unit="checked_record",
                op_id="op-an-1",
            ),
            _ev(
                "e-an-r",
                3,
                "patent-annuity-verification",
                run_id="run-an-1",
                metric_id="annuity_risk_detected",
                unit="risk_detected",
                op_id="op-an-r1",
            ),
            _ev("e-an-c", 4, "patent-annuity-verification", event_type="workflow.completed", run_id="run-an-1"),
            _ev(
                "e-q3-p",
                5,
                "qihu360Workspace",
                run_id="run-q3-1",
                metric_id="proposal_submitted",
                unit="proposal_case",
                mv=2,
                op_id="op-q3-p1",
            ),
            _ev(
                "e-q3-t",
                6,
                "qihu360Workspace",
                run_id="run-q3-1",
                metric_id="document_forwarded",
                unit="transfer_notice",
                mv=2,
                op_id="op-q3-t1",
            ),
            _ev(
                "e-q3-lp",
                7,
                "qihu360Proposal",
                run_id="run-q3-old-p",
                unit="proposal_case",
                mv=1,
                op_id="op-q3-old-p1",
            ),
            _ev(
                "e-q3-lt",
                8,
                "qihu360Transfer",
                run_id="run-q3-old-t",
                unit="transfer_notice",
                mv=1,
                op_id="op-q3-old-t1",
            ),
        ],
    }
    resp = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {inst_tok}"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["rejectedEvents"] == []
    assert len(body["acceptedEventIds"]) == 8
    assert body["catalogStatus"] == "matched"

    raw_wfs = client.get("/api/v1/metrics/workflows?groupBy=raw", headers=admin_headers).json()["items"]
    by_wf = {item["workflowId"]: item for item in raw_wfs}
    assert "patent-annuity-verification" in by_wf
    assert "qihu360Proposal" in by_wf
    assert by_wf["qihu360Proposal"]["canonicalWorkflowId"] == "qihu360Workspace"
    assert by_wf["qihu360Proposal"]["legacyAlias"] is True
    assert by_wf["qihu360Transfer"]["canonicalWorkflowId"] == "qihu360Workspace"

    canon_wfs = client.get("/api/v1/metrics/workflows?groupBy=canonical", headers=admin_headers).json()["items"]
    canon_ids = {item["workflowId"] for item in canon_wfs}
    assert "qihu360Proposal" not in canon_ids
    assert "qihu360Transfer" not in canon_ids
    assert "qihu360Workspace" in canon_ids


def test_r703_cross_version_quarantine_recovery_and_idempotency(managed_db_url: str) -> None:
    client, admin_headers, inst_tok = _make_app(managed_db_url)
    full_catalog = client.get("/api/v1/measurement-catalog", headers=admin_headers).json()["catalog"]
    old_catalog = _old_catalog_without_annuity_and_workspace(full_catalog)

    # Activate older server catalog lacking patent-annuity-verification
    act_old = client.post("/api/v1/measurement-catalog/activate", json=old_catalog, headers=admin_headers)
    assert act_old.status_code == 200

    # Ordinary installation token MUST NOT activate or rollback catalogs or reclassify
    for path, payload in [
        ("/api/v1/measurement-catalog/activate", full_catalog),
        ("/api/v1/measurement-catalog/rollback", None),
        ("/api/v1/measurements/reclassify", None),
    ]:
        r = client.post(path, json=payload, headers={"Authorization": f"Bearer {inst_tok}"})
        assert r.status_code in {401, 403}

    # Test 1: 12 legitimate annuity events from newer client catalog -> quarantined, NOT permanently dropped, NOT in metrics
    events = [
        _ev("e-start", 1, "patent-annuity-verification", event_type="workflow.started", run_id="run-q-1"),
        *[
            _ev(
                f"e-an-{i}",
                i + 1,
                "patent-annuity-verification",
                run_id="run-q-1",
                metric_id="annuity_verified",
                unit="checked_record",
                op_id=f"op-q-{i}",
            )
            for i in range(1, 13)
        ],
        _ev("e-done", 14, "patent-annuity-verification", event_type="workflow.completed", run_id="run-q-1"),
    ]
    r1 = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-ahead-12",
            "installationId": "inst-r3-01",
            "firstSequence": 1,
            "lastSequence": 14,
            "catalogSchemaVersion": 2,
            "catalogVersion": full_catalog["catalogVersion"],
            "catalogDigest": full_catalog["contentDigest"],
            "events": events,
        },
        headers={"Authorization": f"Bearer {inst_tok}"},
    )
    assert r1.status_code == 200
    b1 = r1.json()
    assert b1["rejectedEvents"] == []
    assert len(b1["quarantinedEventIds"]) == 12
    assert b1["catalogStatus"] == "version_mismatch"

    ov_before = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov_before["verifiedItems"] == 0
    assert ov_before["catalogPendingApprovalEventCount"] == 12

    # Test 4: Newer catalog version carrying INVALID itemCount MUST STILL be rejected immediately
    bad_ev_resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-ahead-bad",
            "installationId": "inst-r3-01",
            "firstSequence": 20,
            "lastSequence": 21,
            "catalogSchemaVersion": 2,
            "catalogVersion": "99.0.0-future",
            "events": [
                _ev("e-bad-neg", 20, "futureWorkflowX", item_count=-5, metric_id="m1", unit="u1"),
                _ev("e-bad-flt", 21, "futureWorkflowX", item_count=1.5, metric_id="m1", unit="u1"),
            ],
        },
        headers={"Authorization": f"Bearer {inst_tok}"},
    )
    assert bad_ev_resp.status_code == 200
    bad_body = bad_ev_resp.json()
    assert len(bad_body["rejectedEvents"]) == 2
    by_id = {e["eventId"]: e for e in bad_body["rejectedEvents"]}
    assert by_id["e-bad-neg"]["permanent"] is True
    assert by_id["e-bad-neg"]["errorCode"] in {"INVALID_ITEM_COUNT", "SENSITIVE_DATA_REJECTED"}
    assert by_id["e-bad-flt"]["permanent"] is True
    assert by_id["e-bad-flt"]["errorCode"] == "INVALID_ITEM_COUNT"

    # Rogue unknown workflow WITHOUT catalog version marker is STILL permanently rejected
    rogue_resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-rogue",
            "installationId": "inst-r3-01",
            "firstSequence": 30,
            "lastSequence": 30,
            "events": [_ev("e-rogue", 30, "unregisteredRogueWf", metric_id="m1", unit="u1")],
        },
        headers={"Authorization": f"Bearer {inst_tok}"},
    )
    assert rogue_resp.status_code == 200
    assert rogue_resp.json()["rejectedEvents"][0]["errorCode"] == "WORKFLOW_UNKNOWN"

    # Test 5: Failed catalog activation preserves current working catalog
    broken = copy.deepcopy(full_catalog)
    broken["contentDigest"] = "0" * 64
    fail_act = client.post("/api/v1/measurement-catalog/activate", json=broken, headers=admin_headers)
    assert fail_act.status_code == 400
    assert client.get("/api/v1/telemetry/config").json()["catalogVersion"] == "10.3r1-legacy"

    # Test 2: Activate latest trusted catalog & reclassify -> exact 12 verified, reconciliation passes
    act_new = client.post("/api/v1/measurement-catalog/activate", json=full_catalog, headers=admin_headers)
    assert act_new.status_code == 200
    rec1 = client.post("/api/v1/measurements/reclassify", headers=admin_headers).json()
    assert rec1["promoted"] == 12
    assert rec1["rebuiltOperations"] == 12

    ov_after = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov_after["verifiedItems"] == 12
    assert ov_after["catalogPendingApprovalEventCount"] == 0

    reconcile = client.get("/api/v1/reconciliation?workflowId=patent-annuity-verification", headers=admin_headers).json()
    assert reconcile["consistent"] is True

    # Test 3: Re-activating same catalog & re-running reclassify MUST remain exactly 12 (zero double count)
    assert client.post("/api/v1/measurement-catalog/activate", json=full_catalog, headers=admin_headers).status_code == 200
    rec2 = client.post("/api/v1/measurements/reclassify", headers=admin_headers).json()
    assert rec2["promoted"] == 0
    ov_repeat = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov_repeat["verifiedItems"] == 12


def test_r702_schema_v2_digest_ignores_manifest_provenance() -> None:
    path = Path(__file__).resolve().parent.parent / "app" / "catalog" / "measurement-catalog.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["schemaVersion"] == 2
    assert "sourceRevision" not in data
    assert "generatedAt" not in data
    cat = TrustedMeasurementCatalog.from_file(path)
    assert cat.summary()["available"] is True
    assert cat.summary()["contentDigest"] == compute_catalog_digest(data)
