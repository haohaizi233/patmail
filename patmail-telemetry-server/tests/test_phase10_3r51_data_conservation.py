"""Phase 10.3-R5.1 B09: End-to-end data conservation across 100 unique business operations."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def test_b09_data_conservation_100_unique_operations(managed_db_url: str) -> None:
    """Independent expected counts: 70 verified, 10 failed, 8 skipped, 7 pending, 5 unknown."""
    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="b09-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-b09",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "b09-key",
        "X-Org-Id": "org-b09",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-b09",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-b09-01", "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    # Plan 100 unique operationIds with exact independent expected counts.
    plan = (
        [("verified", "success")] * 70
        + [("failed", "failed")] * 10
        + [("skipped", "skipped")] * 8
        + [("pending", "waiting_for_confirmation")] * 7
        + [("unknown", "unknown")] * 5
    )
    assert len(plan) == 100

    events: list[dict[str, Any]] = []
    for idx, (kind, status) in enumerate(plan, start=1):
        op_id = f"cons_op_{idx:03d}"
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-cons-{idx:03d}",
                "installationId": "inst-b09-01",
                "sequence": idx,
                "occurredAt": now_iso,
                "eventType": f"business.item.{kind}",
                "severity": "warning" if kind in {"failed", "unknown"} else "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run-cons-100"},
                "trace": {"traceId": "tr-cons-100"},
                "outcome": {"status": status, "certainty": "unconfirmed" if kind in {"pending", "unknown"} else "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": "hague_draft_save",
                    "businessUnit": "hague_draft",
                    "measurementVersion": 1,
                    "operationId": op_id,
                    "businessItemId": op_id,
                },
            }
        )

    batch = {
        "protocolVersion": 1,
        "batchId": "batch-cons-100",
        "installationId": "inst-b09-01",
        "firstSequence": 1,
        "lastSequence": 100,
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "extensionVersion": "2.0.0",
        "events": events,
    }

    r1 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_headers)
    assert r1.status_code == 200, r1.text
    assert len(r1.json()["acceptedEventIds"]) == 100
    assert len(r1.json()["rejectedEvents"]) == 0

    # Duplicate replay MUST produce 100 duplicates and zero double-counting.
    r2 = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_headers)
    assert r2.status_code == 200
    assert len(r2.json()["duplicateEventIds"]) == 100

    # Also add a legacy_unknown batch and verify it does NOT pollute official verified counts!
    leg_batch = {
        "protocolVersion": 1,
        "batchId": "batch-cons-leg",
        "installationId": "inst-b09-01",
        "firstSequence": 101,
        "lastSequence": 101,
        "catalogIdentityState": "legacy_unknown",
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-cons-leg-1",
                "installationId": "inst-b09-01",
                "sequence": 101,
                "occurredAt": now_iso,
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run-cons-leg"},
                "trace": {"traceId": "tr-cons-leg"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": "hague_draft_save",
                    "businessUnit": "hague_draft",
                    "measurementVersion": 1,
                    "operationId": "cons_op_legacy_only",
                    "businessItemId": "cons_op_legacy_only",
                },
            }
        ],
    }
    rl = client.post("/api/v1/telemetry/events/batch", json=leg_batch, headers=inst_headers)
    assert rl.status_code == 200
    assert "ev-cons-leg-1" in rl.json()["quarantinedEventIds"]

    # Ordinary reclassify MUST NOT promote legacy_unknown.
    rc = client.post("/api/v1/measurements/reclassify", headers=admin_headers)
    assert rc.status_code == 200
    assert rc.json()["promoted"] == 0

    ov = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    h = next(u for u in ov["volumeByUnit"] if u["workflowId"] == "hague" and u["metricId"] == "hague_draft_save")
    assert h["verified"] == 70
    assert h["failed"] == 10
    assert h["skipped"] == 8
    assert h["pending"] == 7
    assert h["unknown"] == 5

    rec = client.get("/api/v1/reconciliation", headers=admin_headers).json()
    assert rec["consistent"] is True
