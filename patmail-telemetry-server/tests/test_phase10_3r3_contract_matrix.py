"""Phase 10.3-R3 R702.7: Full dynamic contract compatibility matrix across EVERY registered workflow & metric."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_event(
    event_id: str,
    seq: int,
    wf_id: str,
    cat_id: str,
    metric_id: str,
    unit: str,
    mv: int,
    agg: str,
    conf: str,
    count: Any = 1,
    event_type: str = "business.item.verified",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-matrix-01",
        "sequence": seq,
        "occurredAt": "2026-12-25T05:00:00Z",
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, "categoryId": cat_id, "runId": f"run-mx-{wf_id}", "attemptId": "att-1"},
        "trace": {"traceId": f"trc-mx-{wf_id}"},
        "outcome": {"status": "success", "certainty": "confirmed"},
        "metrics": {"itemCount": count},
        "attributes": {
            "metricId": metric_id,
            "businessUnit": unit,
            "measurementVersion": mv,
            "measurementAggregation": agg,
            "measurementConfirmation": conf,
            "operationId": f"op-{event_id}",
        },
    }


def test_r702_full_catalog_contract_compatibility_matrix(managed_db_url: str) -> None:
    catalog_path = Path(__file__).resolve().parent.parent / "app" / "catalog" / "measurement-catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="matrix-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-matrix",
    )
    client = TestClient(create_app(settings))
    admin_headers = {
        "X-Admin-Key": "matrix-admin-key",
        "X-Org-Id": "org-matrix",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-mx",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-mx"}, headers=admin_headers).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-matrix-01", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
    ).json()
    tok = {"Authorization": f"Bearer {inst['token']}"}

    valid_events: list[dict[str, Any]] = []
    invalid_events: list[dict[str, Any]] = []
    seq = 1
    for wf in catalog["workflows"]:
        wf_id = wf["workflowId"]
        cat_id = wf["categoryId"]
        for m in wf["metrics"]:
            mid = m["metricId"]
            unit = m["unit"]
            mv = int(m["measurementVersion"])
            agg = m["aggregation"]
            conf = m["confirmation"]
            # Positive sample
            valid_events.append(_make_event(f"ok-{seq}", seq, wf_id, cat_id, mid, unit, mv, agg, conf, count=1))
            seq += 1
            # Negative samples: wrong unit, wrong metricId, wrong version, invalid count (negative / float)
            invalid_events.append(_make_event(f"badu-{seq}", seq, wf_id, cat_id, mid, f"{unit}_wrong", mv, agg, conf, count=1))
            seq += 1
            invalid_events.append(_make_event(f"badm-{seq}", seq, wf_id, cat_id, f"{mid}_wrong", unit, mv, agg, conf, count=1))
            seq += 1
            invalid_events.append(_make_event(f"badv-{seq}", seq, wf_id, cat_id, mid, unit, mv + 99, agg, conf, count=1))
            seq += 1
            invalid_events.append(_make_event(f"badc-{seq}", seq, wf_id, cat_id, mid, unit, mv, agg, conf, count=1.5))
            seq += 1
            invalid_events.append(
                _make_event(
                    f"bado-{seq}", seq, wf_id, cat_id, mid, unit, mv, agg, conf, count=1, event_type="business.item.bogus"
                )
            )
            seq += 1

    # Send positive matrix
    r_ok = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-matrix-ok",
            "installationId": "inst-matrix-01",
            "firstSequence": 1,
            "lastSequence": seq,
            "catalogSchemaVersion": catalog["schemaVersion"],
            "catalogVersion": catalog["catalogVersion"],
            "catalogDigest": catalog["contentDigest"],
            "events": valid_events,
        },
        headers=tok,
    )
    assert r_ok.status_code == 200
    body_ok = r_ok.json()
    assert body_ok["rejectedEvents"] == [], f"Unexpected rejections: {body_ok['rejectedEvents']}"
    assert len(body_ok["acceptedEventIds"]) == len(valid_events)

    # Send negative matrix in batches of 50 -> EVERY invalid event MUST be rejected and NEVER enter metrics
    rejected_total = 0
    for idx in range(0, len(invalid_events), 50):
        chunk = invalid_events[idx : idx + 50]
        r_bad = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"b-matrix-bad-{idx}",
                "installationId": "inst-matrix-01",
                "firstSequence": chunk[0]["sequence"],
                "lastSequence": chunk[-1]["sequence"],
                "catalogSchemaVersion": catalog["schemaVersion"],
                "catalogVersion": catalog["catalogVersion"],
                "catalogDigest": catalog["contentDigest"],
                "events": chunk,
            },
            headers=tok,
        )
        assert r_bad.status_code == 200
        body_bad = r_bad.json()
        assert body_bad["acceptedEventIds"] == [], f"Invalid events accepted: {body_bad['acceptedEventIds']}"
        rejected_total += len(body_bad["rejectedEvents"])

    assert rejected_total == len(invalid_events)

    ov = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov["verifiedItems"] == len(valid_events)
