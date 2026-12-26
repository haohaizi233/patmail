"""Phase 10.3-R5.2D Batch 1: P0 Blockers D01 (UTC timestamp filtering) & D03 (catalog anomaly across restart)."""

from __future__ import annotations

import copy
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_app(db_url: str, org_id: str = "org-d01") -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="r52d-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "r52d-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-r52d",
    }
    return client, app, admin


def _enroll(client: TestClient, admin: dict[str, str], inst_id: str) -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "1.9.0"},
    )
    assert inst.status_code == 200
    return {"Authorization": f"Bearer {inst.json()['token']}"}


def _legacy_event(event_id: str, inst_id: str, seq: int, op_id: str, occurred_at: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": "business.item.verified",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
        "outcome": {"status": "success", "certainty": "confirmed"},
        "metrics": {"itemCount": 1},
        "attributes": {
            "metricId": "annuity_verified",
            "businessUnit": "checked_record",
            "measurementVersion": 2,
            "operationId": op_id,
            "businessItemId": op_id,
        },
    }


def _extra_wf_catalog(base_cat: dict[str, Any], version: str, extra_wf_id: str) -> dict[str, Any]:
    cand = copy.deepcopy(base_cat)
    cand["catalogVersion"] = version
    cand["workflows"].append(
        {
            "workflowId": extra_wf_id,
            "workflowVersion": "1.0.0",
            "category": "quality-check",
            "measurementProfile": "batch_verified",
            "primaryMetricId": f"{extra_wf_id}_verified",
            "metrics": [
                {
                    "metricId": f"{extra_wf_id}_verified",
                    "unit": "checked_record",
                    "aggregation": "sum",
                    "confirmation": "immediate",
                    "measurementVersion": 1,
                }
            ],
        }
    )
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def test_d01_utc_offset_normalization_and_naive_rejection(managed_db_url: str) -> None:
    client, _app, admin = _make_app(managed_db_url, "org-d01")
    inst_hdrs = _enroll(client, admin, "inst-d01")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    # Event 1: 2026-12-26T06:00:00Z (== 14:00+08:00)
    # Event 2: 2026-12-26T14:30:00.500+08:00 (== 06:30:00.500Z)
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d01",
            "installationId": "inst-d01",
            "firstSequence": 1,
            "lastSequence": 2,
            "catalogIdentityState": "legacy_unknown",
            "extensionVersion": "1.9.0",
            "events": [
                _legacy_event("ev-d01-utc", "inst-d01", 1, "op-d01-1", "2026-12-26T06:00:00Z"),
                _legacy_event("ev-d01-off", "inst-d01", 2, "op-d01-2", "2026-12-26T14:30:00.500+08:00"),
            ],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text

    # Equivalent range in Z vs +08:00 MUST select the EXACT same 2 events and produce identical scopeDigest!
    p_utc = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "utc check",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
        },
        headers=admin,
    )
    assert p_utc.status_code == 200, p_utc.text
    p_bjt = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "bjt check",
            "from": "2026-12-26T13:00:00+08:00",
            "to": "2026-12-26T15:00:00+08:00",
        },
        headers=admin,
    )
    assert p_bjt.status_code == 200, p_bjt.text
    assert sorted(p_utc.json()["candidateEventIds"]) == ["ev-d01-off", "ev-d01-utc"]
    assert sorted(p_bjt.json()["candidateEventIds"]) == ["ev-d01-off", "ev-d01-utc"]
    assert p_utc.json()["scopeDigest"] == p_bjt.json()["scopeDigest"]

    # Out-of-range +08:00 window (05:00+08..07:00+08 == Dec 25 21:00Z..23:00Z) MUST select 0 events!
    p_out = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "out of range",
            "from": "2026-12-26T05:00:00+08:00",
            "to": "2026-12-26T07:00:00+08:00",
        },
        headers=admin,
    )
    assert p_out.status_code == 200, p_out.text
    assert p_out.json()["matchedEventCount"] == 0
    assert p_out.json()["candidateEventIds"] == []

    # Naive timestamp without timezone MUST return 400 INVALID_RESOLUTION_FILTER (NEVER 500!).
    p_naive = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "naive ts",
            "from": "2026-12-26T05:00:00",
            "to": "2026-12-26T07:00:00Z",
        },
        headers=admin,
    )
    assert p_naive.status_code == 400, p_naive.text
    assert p_naive.json()["detail"]["errorCode"] == "INVALID_RESOLUTION_FILTER"


def test_d03_regression_survives_restart_and_restoring_recovers_health(managed_db_url: str) -> None:
    client1, app1, admin1 = _make_app(managed_db_url, "org-d03")
    cat1 = client1.get("/api/v1/measurement-catalog", headers=admin1).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "d03-rev2", "d03-extra-wf")
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin1).status_code == 200

    # Regress DB pointer to rev 1 + old digest (keeping history table intact with rev 2).
    with app1.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app1.state.db.adapt_sql(
                "UPDATE measurement_catalog_state SET revision = 1, active_digest = ? WHERE id = 'singleton'"
            ),
            (cat1["contentDigest"],),
        )

    # Original process returns 503 and marks stale.
    assert client1.get("/api/v1/telemetry/config").status_code == 503
    h1 = app1.state.catalog_service.health_snapshot()
    assert h1["snapshotConsistent"] is False
    assert h1["lastReloadErrorCode"] == "CATALOG_REVISION_REGRESSION"

    # Restarted NEW process MUST ALSO detect regression from persistent history and return 503 (NOT 200 rev 1!).
    client2, app2, _admin2 = _make_app(managed_db_url, "org-d03")
    cfg2 = client2.get("/api/v1/telemetry/config")
    assert cfg2.status_code == 503, cfg2.text
    h2 = app2.state.catalog_service.health_snapshot()
    assert h2["snapshotConsistent"] is False
    assert h2["lastReloadErrorCode"] == "CATALOG_REVISION_REGRESSION"

    # Restoring DB pointer back to rev 2 + matching digest MUST return 200 AND clear health flags cleanly!
    with app2.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app2.state.db.adapt_sql(
                "UPDATE measurement_catalog_state SET revision = 2, active_digest = ? WHERE id = 'singleton'"
            ),
            (cat2["contentDigest"],),
        )

    cfg1_rec = client1.get("/api/v1/telemetry/config")
    assert cfg1_rec.status_code == 200, cfg1_rec.text
    assert cfg1_rec.json()["catalogRevision"] == 2
    h1_rec = app1.state.catalog_service.health_snapshot()
    assert h1_rec["snapshotConsistent"] is True, h1_rec
    assert h1_rec["recoveryPending"] is False, h1_rec
    assert h1_rec["lastReloadErrorCode"] is None, h1_rec


def test_d03_deleted_pointer_restart_does_not_crash_or_reseed(managed_db_url: str) -> None:
    client1, app1, admin1 = _make_app(managed_db_url, "org-d03-del")
    cat1 = client1.get("/api/v1/measurement-catalog", headers=admin1).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "d03-del-rev2", "d03-del-wf")
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin1).status_code == 200

    # Delete singleton pointer while keeping history table intact.
    with app1.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_state WHERE id = 'singleton'")

    # Brand-new process restart MUST NOT throw UNIQUE constraint error on history.revision!
    client2, app2, _admin2 = _make_app(managed_db_url, "org-d03-del")
    cfg2 = client2.get("/api/v1/telemetry/config")
    assert cfg2.status_code == 503, cfg2.text
    h2 = app2.state.catalog_service.health_snapshot()
    assert h2["snapshotConsistent"] is False
    assert h2["lastReloadErrorCode"] == "CATALOG_STATE_MISSING"


def test_overview_metrics_exposes_real_catalog_health(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-overview-health")
    healthy = client.get("/api/v1/metrics/overview", headers=admin)
    assert healthy.status_code == 200, healthy.text
    body = healthy.json()
    assert body["catalogSnapshotConsistent"] is True
    assert body["catalogRecoveryPending"] is False
    assert body["catalogHealth"]["snapshotConsistent"] is True
    assert body["catalogHealth"]["recoveryPending"] is False

    # Simulate DB state loss and confirm overview flips cleanly to warning state.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_state WHERE id = 'singleton'")
    degraded = client.get("/api/v1/metrics/overview", headers=admin)
    assert degraded.status_code == 200, degraded.text
    dbody = degraded.json()
    assert dbody["catalogSnapshotConsistent"] is False
    assert dbody["catalogRecoveryPending"] is True
    assert dbody["catalogHealth"]["snapshotConsistent"] is False
