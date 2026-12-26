"""Phase 10.3-R5 R906: Synthetic 22nd workflow onboarding without touching shared infrastructure."""

from __future__ import annotations

import copy
import json
from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH, compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_n_plus_1_catalog(base: dict[str, Any]) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = "10.3r5-synthetic-22"
    cand["workflows"].append(
        {
            "workflowId": "synthetic-observability-workflow",
            "categoryId": "synthetic",
            "workflowVersion": "1.0.0",
            "measurementProfile": "explicit_item_verified",
            "primaryMetricId": "synthetic_records_processed",
            "metrics": [
                {
                    "metricId": "synthetic_records_processed",
                    "unit": "synthetic_record",
                    "measurementVersion": 1,
                    "aggregation": "sum",
                    "confirmation": "immediate",
                },
                {
                    "metricId": "synthetic_files_verified",
                    "unit": "synthetic_file",
                    "measurementVersion": 1,
                    "aggregation": "sum",
                    "confirmation": "immediate",
                },
            ],
        }
    )
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def test_r906_synthetic_22nd_workflow_onboarding_and_hot_reclassify(managed_db_url: str) -> None:
    # Ensure production catalog is completely clean of synthetic test workflow.
    prod_raw = DEFAULT_CATALOG_PATH.read_text(encoding="utf-8")
    assert "synthetic-observability-workflow" not in prod_raw

    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="test-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-r906",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "test-admin-key",
        "X-Org-Id": "org-r906",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-r906",
    }

    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-synth"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-r906-01",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.1.0",
        },
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}

    base_catalog = json.loads(prod_raw)
    next_catalog = _make_n_plus_1_catalog(base_catalog)
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    batch = {
        "protocolVersion": 1,
        "batchId": "batch-r906-1",
        "installationId": "inst-r906-01",
        "firstSequence": 1,
        "lastSequence": 4,
        "catalogSchemaVersion": next_catalog["schemaVersion"],
        "catalogVersion": next_catalog["catalogVersion"],
        "catalogDigest": next_catalog["contentDigest"],
        "extensionVersion": "2.1.0",
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-syn-start",
                "installationId": "inst-r906-01",
                "sequence": 1,
                "occurredAt": now_iso,
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.1.0"},
                "workflow": {"workflowId": "synthetic-observability-workflow", "runId": "run-syn-1"},
                "trace": {"traceId": "tr-syn-1"},
                "outcome": {"status": "started", "certainty": "not_applicable"},
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-syn-m1",
                "installationId": "inst-r906-01",
                "sequence": 2,
                "occurredAt": now_iso,
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.1.0"},
                "workflow": {"workflowId": "synthetic-observability-workflow", "runId": "run-syn-1"},
                "trace": {"traceId": "tr-syn-1"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 3},
                "attributes": {
                    "metricId": "synthetic_records_processed",
                    "businessUnit": "synthetic_record",
                    "measurementVersion": 1,
                    "operationId": "syn_op_1",
                },
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-syn-m2",
                "installationId": "inst-r906-01",
                "sequence": 3,
                "occurredAt": now_iso,
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.1.0"},
                "workflow": {"workflowId": "synthetic-observability-workflow", "runId": "run-syn-1"},
                "trace": {"traceId": "tr-syn-1"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 2},
                "attributes": {
                    "metricId": "synthetic_files_verified",
                    "businessUnit": "synthetic_file",
                    "measurementVersion": 1,
                    "operationId": "syn_op_2",
                },
            },
            {
                "schemaVersion": 1,
                "eventId": "ev-syn-end",
                "installationId": "inst-r906-01",
                "sequence": 4,
                "occurredAt": now_iso,
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.1.0"},
                "workflow": {"workflowId": "synthetic-observability-workflow", "runId": "run-syn-1"},
                "trace": {"traceId": "tr-syn-1"},
                "outcome": {"status": "success", "certainty": "confirmed"},
            },
        ],
    }

    # 1. Before N+1 activation: business events are safely quarantined (NOT rejected permanently, NOT counted yet).
    ack = client.post("/api/v1/telemetry/events/batch", json=batch, headers=inst_headers)
    assert ack.status_code == 200, ack.text
    ack_body = ack.json()
    assert len(ack_body["acceptedEventIds"]) == 4
    assert len(ack_body["rejectedEvents"]) == 0
    assert set(ack_body.get("quarantinedEventIds") or []) == {"ev-syn-m1", "ev-syn-m2"}

    ov_before = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert not [u for u in (ov_before.get("volumeByUnit") or []) if u.get("workflowId") == "synthetic-observability-workflow"]

    # 2. Hot-activate N+1 catalog without server restart & reclassify.
    act = client.post("/api/v1/measurement-catalog/activate", json=next_catalog, headers=admin_headers)
    assert act.status_code == 200, act.text
    assert act.json()["summary"]["workflowCount"] == len(base_catalog["workflows"]) + 1

    rec1 = client.post("/api/v1/measurements/reclassify", headers=admin_headers)
    assert rec1.status_code == 200, rec1.text
    assert rec1.json()["promoted"] == 2

    # 3. Reclassify again is strictly idempotent.
    rec2 = client.post("/api/v1/measurements/reclassify", headers=admin_headers)
    assert rec2.status_code == 200, rec2.text
    assert rec2.json()["promoted"] == 0

    ov_after = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    vol = ov_after.get("volumeByUnit") or []
    m1 = next(
        (
            u
            for u in vol
            if u["workflowId"] == "synthetic-observability-workflow" and u["metricId"] == "synthetic_records_processed"
        ),
        None,
    )
    m2 = next(
        (u for u in vol if u["workflowId"] == "synthetic-observability-workflow" and u["metricId"] == "synthetic_files_verified"),
        None,
    )
    assert m1 is not None and m1["verified"] == 3
    assert m2 is not None and m2["verified"] == 2

    reconcile = client.get("/api/v1/reconciliation", headers=admin_headers).json()
    assert reconcile["consistent"] is True
