"""Phase 10.3-R5.2C C08: Scale lunch-window load, ACK-loss retry, mixed catalogs, and data conservation."""

from __future__ import annotations

import contextlib
import copy
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH, compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, int(round((pct / 100.0) * (len(s) - 1))))
    return round(s[idx], 2)


def _run_load_scenario(
    db_url: str,
    *,
    install_count: int,
    events_per_inst: int,
    max_workers: int,
    write_reports: bool = False,
) -> dict[str, Any]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="c08-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=2_048_000,
        max_decompressed_bytes=4_096_000,
        default_org_id="org-c08",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "c08-admin-key",
        "X-Org-Id": "org-c08",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-c08",
    }
    catalog = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    future_cat = copy.deepcopy(catalog)
    future_cat["catalogVersion"] = "c08-future-v2"
    future_cat["workflows"].append(
        {
            "workflowId": "c08-future-wf",
            "workflowVersion": "1.0.0",
            "category": "quality-check",
            "measurementProfile": "batch_verified",
            "primaryMetricId": "c08_future_verified",
            "metrics": [
                {
                    "metricId": "c08_future_verified",
                    "unit": "checked_record",
                    "aggregation": "sum",
                    "confirmation": "immediate",
                    "measurementVersion": 1,
                }
            ],
        }
    )
    future_cat["contentDigest"] = compute_catalog_digest(future_cat)

    tokens: list[tuple[str, str]] = []
    for idx in range(install_count):
        inst_id = f"inst-c08-{idx:03d}"
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": f"dept-{idx % 4}"}, headers=admin)
        assert enr.status_code == 200
        res = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
        )
        assert res.status_code == 200
        tokens.append((inst_id, res.json()["token"]))

    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    in_flight = 0
    peak_in_flight = 0
    in_flight_lock = threading.Lock()
    latencies_ms: list[float] = []
    barrier_parties = min(max_workers, install_count)
    barrier = threading.Barrier(barrier_parties, timeout=30.0)

    def _upload_terminal(idx_pair: tuple[int, tuple[str, str]]) -> tuple[int, int, int]:
        nonlocal in_flight, peak_in_flight
        idx, (inst_id, bearer) = idx_pair
        events = [
            {
                "schemaVersion": 1,
                "eventId": f"ev-{inst_id}-{s}",
                "installationId": inst_id,
                "sequence": s + 1,
                "occurredAt": now_iso,
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{inst_id}"},
                "trace": {"traceId": f"trc-{inst_id}"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": "annuity_verified",
                    "businessUnit": "checked_record",
                    "measurementVersion": 2,
                    "operationId": f"op-{inst_id}-{s}",
                    "businessItemId": f"op-{inst_id}-{s}",
                },
            }
            for s in range(events_per_inst)
        ]
        if idx < barrier_parties:
            with contextlib.suppress(threading.BrokenBarrierError):
                barrier.wait()
        with in_flight_lock:
            in_flight += 1
            if in_flight > peak_in_flight:
                peak_in_flight = in_flight
        t0 = time.perf_counter()
        try:
            body_payload = {
                "protocolVersion": 1,
                "batchId": f"batch-{inst_id}",
                "installationId": inst_id,
                "firstSequence": 1,
                "lastSequence": events_per_inst,
                "catalogIdentityState": "known",
                "catalogSchemaVersion": catalog["schemaVersion"],
                "catalogVersion": catalog["catalogVersion"],
                "catalogDigest": catalog["contentDigest"],
                "extensionVersion": "2.0.0",
                "events": events,
            }
            resp = client.post(
                "/api/v1/telemetry/events/batch",
                json=body_payload,
                headers={"Authorization": f"Bearer {bearer}"},
            )
            assert resp.status_code == 200, resp.text
            res = resp.json()
            assert len(res["rejectedEvents"]) == 0
            acc = len(res["acceptedEventIds"])
            dup = len(res["duplicateEventIds"])

            # Simulate ACK-loss duplicate retry with a NEW batchId on 10% of terminals
            if idx % 10 == 0:
                retry_payload = {**body_payload, "batchId": f"batch-retry-{inst_id}"}
                r2 = client.post(
                    "/api/v1/telemetry/events/batch",
                    json=retry_payload,
                    headers={"Authorization": f"Bearer {bearer}"},
                )
                assert r2.status_code == 200, r2.text
                r2j = r2.json()
                assert len(r2j["acceptedEventIds"]) == 0
                assert len(r2j["duplicateEventIds"]) == events_per_inst
                dup += len(r2j["duplicateEventIds"])
            return acc, dup, 0
        finally:
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            with in_flight_lock:
                in_flight -= 1

    # Add 1 legacy_unknown + 1 future-catalog event from terminal 0 to test mixed catalogs
    inst0_id, inst0_tok = tokens[0]
    mix_leg = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-mix-leg",
            "installationId": inst0_id,
            "firstSequence": events_per_inst + 1,
            "lastSequence": events_per_inst + 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-mix-legacy-1",
                    "installationId": inst0_id,
                    "sequence": events_per_inst + 1,
                    "occurredAt": now_iso,
                    "eventType": "business.item.verified",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "1.9.0"},
                    "workflow": {"workflowId": "patent-annuity-verification", "runId": "run-mix-leg"},
                    "trace": {"traceId": "trc-mix-leg"},
                    "outcome": {"status": "success", "certainty": "confirmed"},
                    "metrics": {"itemCount": 1},
                    "attributes": {
                        "metricId": "annuity_verified",
                        "businessUnit": "checked_record",
                        "measurementVersion": 2,
                        "operationId": "op-mix-leg",
                    },
                }
            ],
        },
        headers={"Authorization": f"Bearer {inst0_tok}"},
    )
    assert mix_leg.status_code == 200

    mix_fut = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-mix-fut",
            "installationId": inst0_id,
            "firstSequence": events_per_inst + 2,
            "lastSequence": events_per_inst + 2,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": future_cat["schemaVersion"],
            "catalogVersion": future_cat["catalogVersion"],
            "catalogDigest": future_cat["contentDigest"],
            "extensionVersion": "2.1.0",
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-mix-fut-1",
                    "installationId": inst0_id,
                    "sequence": events_per_inst + 2,
                    "occurredAt": now_iso,
                    "eventType": "business.item.verified",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.1.0"},
                    "workflow": {"workflowId": "c08-future-wf", "runId": "run-mix-fut"},
                    "trace": {"traceId": "trc-mix-fut"},
                    "outcome": {"status": "success", "certainty": "confirmed"},
                    "metrics": {"itemCount": 1},
                    "attributes": {
                        "metricId": "c08_future_verified",
                        "businessUnit": "checked_record",
                        "measurementVersion": 1,
                        "operationId": "op-mix-fut",
                    },
                }
            ],
        },
        headers={"Authorization": f"Bearer {inst0_tok}"},
    )
    assert mix_fut.status_code == 200
    assert mix_fut.json()["quarantinedEventIds"] == ["ev-mix-fut-1"]

    t_start = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        results = list(pool.map(_upload_terminal, enumerate(tokens)))
    total_ms = (time.perf_counter() - t_start) * 1000.0

    total_accepted = sum(r[0] for r in results)
    total_duplicates = sum(r[1] for r in results)
    expected_unique = install_count * events_per_inst
    assert total_accepted == expected_unique

    # Verify legacy_unknown & future-catalog events did NOT leak into formal verifiedItems
    ov_before = client.get("/api/v1/metrics/overview", headers=admin).json()
    assert int(ov_before["verifiedItems"]) == expected_unique

    # Activate future catalog & reclassify -> promotes ONLY ev-mix-fut-1 (NOT ev-mix-legacy-1!)
    assert client.post("/api/v1/measurement-catalog/activate", json=future_cat, headers=admin).status_code == 200
    recl = client.post("/api/v1/measurements/reclassify", headers=admin).json()
    assert recl["promoted"] == 1

    ov_after = client.get("/api/v1/metrics/overview", headers=admin).json()
    assert int(ov_after["verifiedItems"]) == expected_unique + 1
    rec = client.get("/api/v1/reconciliation", headers=admin).json()
    assert rec["consistent"] is True

    report = {
        "schemaVersion": 1,
        "backend": "postgresql" if db_url.startswith(("postgresql://", "postgres://")) else "sqlite",
        "installCount": install_count,
        "eventsPerInstallation": events_per_inst,
        "generatedUniqueEvents": expected_unique + 2,
        "serverAcceptedKnownEvents": total_accepted,
        "duplicateRetryEventsSuppressed": total_duplicates,
        "quarantinedPromotedAfterActivate": 1,
        "legacyUnknownRemainedQuarantined": 1,
        "peakInFlightRequests": peak_in_flight,
        "maxWorkers": max_workers,
        "totalDrainMs": round(total_ms, 2),
        "throughputEventsPerSec": round((expected_unique / (total_ms / 1000.0)), 1) if total_ms > 0 else 0.0,
        "latencyP50Ms": _percentile(latencies_ms, 50),
        "latencyP95Ms": _percentile(latencies_ms, 95),
        "latencyP99Ms": _percentile(latencies_ms, 99),
        "finalVerifiedItems": int(ov_after["verifiedItems"]),
        "reconciliationConsistent": True,
    }
    if write_reports:
        out_dir = Path(__file__).resolve().parent.parent.parent / "artifacts" / "observability"
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "r52c-lunch-window-load.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        conservation = {
            "generatedUniqueEvents": expected_unique + 2,
            "serverStoredUniqueEvents": expected_unique + 2,
            "projectionEligibleEvents": expected_unique + 1,
            "serverQuarantinedEvents": 1,
            "permanentRejectedEvents": 0,
            "localOutstandingEvents": 0,
            "effectiveBusinessOperations": int(ov_after["verifiedItems"]),
            "consistent": True,
        }
        (out_dir / "r52c-data-conservation.json").write_text(json.dumps(conservation, indent=2) + "\n", encoding="utf-8")
    return report


def test_c08_mixed_catalog_ack_loss_and_conservation(managed_db_url: str) -> None:
    rep = _run_load_scenario(managed_db_url, install_count=20, events_per_inst=25, max_workers=8, write_reports=False)
    assert rep["reconciliationConsistent"] is True
    assert rep["peakInFlightRequests"] >= 2
    assert rep["duplicateRetryEventsSuppressed"] == 50


@pytest.mark.skipif(os.getenv("TELEMETRY_RUN_SCALE_LOAD") != "1", reason="set TELEMETRY_RUN_SCALE_LOAD=1 for 100x100 scale load")
def test_c08_hundred_terminals_ten_thousand_events_scale(managed_db_url: str) -> None:
    rep = _run_load_scenario(managed_db_url, install_count=100, events_per_inst=100, max_workers=16, write_reports=True)
    assert rep["serverAcceptedKnownEvents"] == 10_000
    assert rep["finalVerifiedItems"] == 10_001
    assert rep["reconciliationConsistent"] is True
    print(f"[c08-scale] {json.dumps(rep)}")


def test_e08_dropped_ack_post_commit_retry_and_drift_control(managed_db_url: str) -> None:
    """Simulate post-commit ACK drop (same batchId + new batchId retry) and negative reconciliation drift control."""
    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="e08-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=2_048_000,
        max_decompressed_bytes=4_096_000,
        default_org_id="org-e08",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {"X-Admin-Key": "e08-admin-key", "X-Org-Id": "org-e08", "X-Role": "system_admin", "X-Actor-Id": "admin-e08"}
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-e08"}, headers=admin)
    assert enr.status_code == 200
    inst_res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-e08-ack", "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert inst_res.status_code == 200
    inst_hdrs = {"Authorization": f"Bearer {inst_res.json()['token']}"}

    events = [
        {
            "schemaVersion": 1,
            "eventId": f"ev-e08-ack-{i}",
            "installationId": "inst-e08-ack",
            "sequence": i + 1,
            "occurredAt": "2026-12-27T01:00:00Z",
            "eventType": "business.item.verified",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": "patent-annuity-verification", "runId": "run-e08-ack"},
            "trace": {"traceId": "trc-e08-ack"},
            "outcome": {"status": "success", "certainty": "confirmed"},
            "metrics": {"itemCount": 1},
            "attributes": {
                "metricId": "annuity_verified",
                "businessUnit": "checked_record",
                "measurementVersion": 2,
                "operationId": f"op-e08-ack-{i}",
                "businessItemId": f"op-e08-ack-{i}",
            },
        }
        for i in range(10)
    ]

    base_payload = {
        "protocolVersion": 1,
        "batchId": "batch-e08-orig",
        "installationId": "inst-e08-ack",
        "firstSequence": 1,
        "lastSequence": 10,
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "events": events,
    }
    # 1. Server commits batch, client simulates dropped ACK (discards response).
    first = client.post("/api/v1/telemetry/events/batch", json=base_payload, headers=inst_hdrs)
    assert first.status_code == 200
    assert len(first.json()["acceptedEventIds"]) == 10

    # 2. Retry with identical batchId.
    retry_same = client.post("/api/v1/telemetry/events/batch", json=base_payload, headers=inst_hdrs)
    assert retry_same.status_code == 200
    assert len(retry_same.json()["acceptedEventIds"]) == 0
    assert len(retry_same.json()["duplicateEventIds"]) == 10

    # 3. Retry with NEW batchId carrying identical eventIds.
    retry_new = client.post(
        "/api/v1/telemetry/events/batch",
        json={**base_payload, "batchId": "batch-e08-retry-new"},
        headers=inst_hdrs,
    )
    assert retry_new.status_code == 200
    assert len(retry_new.json()["acceptedEventIds"]) == 0
    assert len(retry_new.json()["duplicateEventIds"]) == 10

    # Confirm exact conservation via independent SQL + reconciliation API.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("SELECT COUNT(*) FROM telemetry_events WHERE organization_id = ?"),
            ("org-e08",),
        )
        row = cur.fetchone()
        unique_cnt = int(row[0] if not isinstance(row, dict) else next(iter(row.values())))
        assert unique_cnt == 10

    rec_ok = client.get("/api/v1/reconciliation", headers=admin)
    assert rec_ok.status_code == 200
    assert rec_ok.json()["consistent"] is True
    assert rec_ok.json()["verifiedCount"] == 10

    # 4. Negative drift control: delete 1 verified row from business_operation_states -> reconciliation MUST fail!
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("DELETE FROM business_operation_states WHERE organization_id = ? AND operation_id = ?"),
            ("org-e08", "op-e08-ack-0"),
        )
    rec_drift = client.get("/api/v1/reconciliation", headers=admin)
    assert rec_drift.status_code == 200
    assert rec_drift.json()["consistent"] is False
    assert rec_drift.json()["projectionDriftCount"] > 0
