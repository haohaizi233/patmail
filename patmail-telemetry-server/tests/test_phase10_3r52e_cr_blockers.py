"""Phase 10.3-R5.2E independent CR targeted blocker regressions (P0-1, P0-2, P1-3).

Verifies:
- P0-1: CLI and direct HistoricalResolutionService(db, repo) enforce authoritative catalog checks.
- P0-2A/B: Ordinary activate/rollback refuse to overwrite inconsistent catalog DB baselines (503).
- P0-2C: Warm cache still detects corrupted or missing active catalog version rows immediately (503).
- P0-2D: True opposite multi-dimensional drift across two distinct metrics/units rolls back with 409
         even when the aggregate outcome delta matches preview exactly.
- P1-3: Invalid timezone offsets (+00:99, -24:00) and UTC boundary overflows (0001+01:00, 9999-01:00)
        are isolated per event (200) on ingest, rejected with 400 on preview, and backfilled as
        invalid_legacy without mutating raw occurred_at or raising HTTP 500.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import cli as server_cli
from app.core.config import Settings
from app.domain.historical_resolution_service import HistoricalResolutionError, HistoricalResolutionService
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_app(db_url: str, org_id: str = "org-cr-r52e") -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="cr-r52e-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "cr-r52e-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-cr-r52e",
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


def _event(
    event_id: str,
    inst_id: str,
    seq: int,
    op_id: str,
    occurred_at: str,
    *,
    workflow_id: str = "patent-annuity-verification",
    metric_id: str = "annuity_verified",
    business_unit: str = "checked_record",
    measurement_version: int = 2,
    event_type: str = "business.item.verified",
    outcome_status: str = "success",
    certainty: str = "confirmed",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": workflow_id, "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
        "outcome": {"status": outcome_status, "certainty": certainty},
        "metrics": {"itemCount": 1},
        "attributes": {
            "metricId": metric_id,
            "businessUnit": business_unit,
            "measurementVersion": measurement_version,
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


def _verified_total(client: TestClient, admin: dict[str, str]) -> int:
    ov = client.get("/api/v1/metrics/overview", headers=admin)
    assert ov.status_code == 200
    return sum(int(item.get("verified") or 0) for item in (ov.json().get("volumeByUnit") or []))


def test_cr_p0_1_cli_and_direct_service_reject_corrupted_catalog_authority(
    managed_db_url: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr-p0-1")
    inst_hdrs = _enroll(client, admin, "inst-cr-p0-1")
    cat1 = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-cr-p0-1",
            "installationId": "inst-cr-p0-1",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [_event("ev-cr-p0-1", "inst-cr-p0-1", 1, "op-cr-p0-1", "2026-12-26T06:00:00Z")],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200

    p1 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat1["contentDigest"], "reason": "rev1 preview"},
        headers=admin,
    )
    assert p1.status_code == 200
    preview = p1.json()

    cat2 = _extra_wf_catalog(cat1, "cr-p0-1-rev2", "cr-p0-1-wf")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    # Fault injection: regress singleton pointer back to rev1 while history remains at rev2.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET revision = 1, active_digest = ? WHERE id = 'singleton'"),
            (cat1["contentDigest"],),
        )

    assert client.get("/api/v1/telemetry/config").status_code == 503

    # Path A: direct CLI-style service construction without explicit catalog_service.
    svc = HistoricalResolutionService(app.state.db, app.state.repo)
    with pytest.raises(HistoricalResolutionError) as exc_info:
        svc.apply(
            resolution_id=preview["resolutionId"],
            organization_id="org-cr-p0-1",
            actor_id="cli-direct",
            actor_role="system_admin",
            idempotency_key="idem-cr-p0-1-direct",
            expected_scope_digest=preview["scopeDigest"],
            expected_catalog_revision=preview["catalogRevision"],
            reason="must fail under regressed pointer",
        )
    assert exc_info.value.status_code == 503
    assert exc_info.value.error_code == "CATALOG_UNAVAILABLE"

    # Path B: actual CLI entrypoint.
    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    rc = server_cli.main(
        [
            "historical-resolution",
            "apply",
            "--org-id",
            "org-cr-p0-1",
            "--resolution-id",
            preview["resolutionId"],
            "--expected-scope-digest",
            preview["scopeDigest"],
            "--expected-catalog-revision",
            str(preview["catalogRevision"]),
            "--idempotency-key",
            "idem-cr-p0-1-cli",
            "--reason",
            "must fail via cli",
        ]
    )
    captured = capsys.readouterr()
    assert rc == 2, f"stdout={captured.out} stderr={captured.err}"
    assert "CATALOG_UNAVAILABLE" in captured.err
    assert _verified_total(client, admin) == 0


def test_cr_p0_2a_ordinary_activate_and_rollback_refuse_ahead_pointer(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr-p0-2a")
    cat1 = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "cr-p0-2a-rev2", "cr-p0-2a-wf2")
    cat3 = _extra_wf_catalog(cat1, "cr-p0-2a-rev3", "cr-p0-2a-wf3")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET revision = 3, active_digest = ? WHERE id = 'singleton'"),
            (cat1["contentDigest"],),
        )

    assert client.get("/api/v1/telemetry/config").status_code == 503
    act_res = client.post("/api/v1/measurement-catalog/activate", json=cat3, headers=admin)
    assert act_res.status_code == 503, act_res.text
    rb_res = client.post(
        "/api/v1/measurement-catalog/rollback",
        params={"targetDigest": cat1["contentDigest"]},
        headers=admin,
    )
    assert rb_res.status_code == 503, rb_res.text
    assert client.get("/api/v1/telemetry/config").status_code == 503


def test_cr_p0_2b_ordinary_activate_refuses_deleted_history(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr-p0-2b")
    cat1 = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "cr-p0-2b-rev2", "cr-p0-2b-wf2")
    cat3 = _extra_wf_catalog(cat1, "cr-p0-2b-rev3", "cr-p0-2b-wf3")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_history")

    assert client.get("/api/v1/telemetry/config").status_code == 503
    act_res = client.post("/api/v1/measurement-catalog/activate", json=cat3, headers=admin)
    assert act_res.status_code == 503, act_res.text
    assert client.get("/api/v1/telemetry/config").status_code == 503


def test_cr_p0_2c_warm_cache_detects_corrupted_or_missing_version_row(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr-p0-2c")
    cat1 = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "cr-p0-2c-rev2", "cr-p0-2c-wf2")
    cat3 = _extra_wf_catalog(cat1, "cr-p0-2c-rev3", "cr-p0-2c-wf3")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    # Warm runtime cache.
    assert client.get("/api/v1/telemetry/config").status_code == 200

    # Corrupt active version payload in DB while cache is hot.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = '{}' WHERE content_digest = ?"),
            (cat2["contentDigest"],),
        )

    assert client.get("/api/v1/telemetry/config").status_code == 503
    assert client.get("/api/v1/measurement-catalog", headers=admin).status_code == 503
    assert client.post("/api/v1/measurement-catalog/activate", json=cat3, headers=admin).status_code == 503
    ov = client.get("/api/v1/metrics/overview", headers=admin).json()
    assert ov["catalogSnapshotConsistent"] is False
    assert ov["catalogHealth"]["lastReloadErrorCode"] == "PERSISTED_CATALOG_INVALID"

    # Delete active version row completely while testing fresh detection.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("DELETE FROM measurement_catalog_versions WHERE content_digest = ?"),
            (cat2["contentDigest"],),
        )

    assert client.get("/api/v1/telemetry/config").status_code == 503
    ov_del = client.get("/api/v1/metrics/overview", headers=admin).json()
    assert ov_del["catalogSnapshotConsistent"] is False
    assert ov_del["catalogHealth"]["lastReloadErrorCode"] == "ACTIVE_CATALOG_ROW_MISSING"


def test_cr_p0_2d_true_opposite_multidim_drift_rolls_back_when_aggregate_matches(managed_db_url: str) -> None:
    """Two distinct metrics/units shift in opposite directions leaving aggregate outcome delta identical."""
    client, app, admin = _make_app(managed_db_url, "org-cr-p0-2d")
    inst_hdrs = _enroll(client, admin, "inst-cr-p0-2d")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    # Seed 06:00Z pending events for op-A (annuity) and op-B (hague), plus 08:00Z verified events for both.
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-cr-p0-2d",
            "installationId": "inst-cr-p0-2d",
            "firstSequence": 1,
            "lastSequence": 4,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _event(
                    "ev-pA-pending",
                    "inst-cr-p0-2d",
                    1,
                    "op-A",
                    "2026-12-26T06:00:00Z",
                    workflow_id="patent-annuity-verification",
                    metric_id="annuity_verified",
                    business_unit="checked_record",
                    measurement_version=2,
                    event_type="business.item.pending",
                    outcome_status="waiting_for_confirmation",
                    certainty="unconfirmed",
                ),
                _event(
                    "ev-pB-pending",
                    "inst-cr-p0-2d",
                    2,
                    "op-B",
                    "2026-12-26T06:00:00Z",
                    workflow_id="hague",
                    metric_id="hague_draft_save",
                    business_unit="hague_draft",
                    measurement_version=1,
                    event_type="business.item.pending",
                    outcome_status="waiting_for_confirmation",
                    certainty="unconfirmed",
                ),
                _event(
                    "ev-pA-verified",
                    "inst-cr-p0-2d",
                    3,
                    "op-A",
                    "2026-12-26T08:00:00Z",
                    workflow_id="patent-annuity-verification",
                    metric_id="annuity_verified",
                    business_unit="checked_record",
                    measurement_version=2,
                    event_type="business.item.verified",
                    outcome_status="success",
                    certainty="confirmed",
                ),
                _event(
                    "ev-pB-verified",
                    "inst-cr-p0-2d",
                    4,
                    "op-B",
                    "2026-12-26T08:00:00Z",
                    workflow_id="hague",
                    metric_id="hague_draft_save",
                    business_unit="hague_draft",
                    measurement_version=1,
                    event_type="business.item.verified",
                    outcome_status="success",
                    certainty="confirmed",
                ),
            ],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text

    # Resolve op-A's 06:00Z pending event first so baseline has op-A pending=1, op-B pending=0.
    p_a = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "workflowId": "patent-annuity-verification",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
            "reason": "seed op-A pending baseline",
        },
        headers=admin,
    )
    assert p_a.status_code == 200, p_a.text
    a_prev = p_a.json()
    ap_a = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": a_prev["resolutionId"],
            "expectedScopeDigest": a_prev["scopeDigest"],
            "expectedCatalogRevision": a_prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-seed-op-A"},
    )
    assert ap_a.status_code == 200, ap_a.text

    # Preview main batch across 07:30Z..08:30Z (covers both op-A and op-B verified events).
    p_main = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "from": "2026-12-26T07:30:00Z",
            "to": "2026-12-26T08:30:00Z",
            "reason": "main batch before opposite shift",
        },
        headers=admin,
    )
    assert p_main.status_code == 200, p_main.text
    main_prev = p_main.json()
    assert main_prev["estimatedDelta"]["expectedOutcomeDelta"] == {"pending": -1, "verified": 2}
    exp_dims = main_prev["estimatedDelta"]["expectedDimensionDelta"]
    assert len(exp_dims) == 2

    # Swap baseline: revoke op-A pending AND apply op-B pending.
    rev_a = client.post(
        f"/api/v1/measurements/historical-resolution/{a_prev['resolutionId']}/revoke",
        json={"reason": "swap baseline"},
        headers=admin,
    )
    assert rev_a.status_code == 200, rev_a.text

    p_b = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "workflowId": "hague",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
            "reason": "seed op-B pending baseline",
        },
        headers=admin,
    )
    assert p_b.status_code == 200, p_b.text
    b_prev = p_b.json()
    ap_b = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": b_prev["resolutionId"],
            "expectedScopeDigest": b_prev["scopeDigest"],
            "expectedCatalogRevision": b_prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-seed-op-B"},
    )
    assert ap_b.status_code == 200, ap_b.text

    # Apply main batch: aggregate outcome delta is still {"pending": -1, "verified": 2},
    # but dimensional deltas swapped between annuity_verified and hague_draft_save -> MUST 409!
    ap_main = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": main_prev["resolutionId"],
            "expectedScopeDigest": main_prev["scopeDigest"],
            "expectedCatalogRevision": main_prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-main-opposite-drift"},
    )
    assert ap_main.status_code == 409, ap_main.text
    assert ap_main.json()["detail"]["errorCode"] == "RESOLUTION_DELTA_MISMATCH"

    # Verify full rollback: both candidate events remain ineligible and unresolved.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT event_id, measurement_eligible, resolution_id FROM telemetry_events "
                "WHERE event_id IN ('ev-pA-verified', 'ev-pB-verified') ORDER BY event_id"
            )
        )
        rows = cur.fetchall()
    assert len(rows) == 2
    for row in rows:
        d = dict(row) if hasattr(row, "keys") else {"event_id": row[0], "measurement_eligible": row[1], "resolution_id": row[2]}
        assert int(d["measurement_eligible"] or 0) == 0
        assert d["resolution_id"] is None
    assert _verified_total(client, admin) == 0


def test_cr_p1_3_invalid_offset_and_utc_overflow_isolated_never_500(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr-p1-3")
    inst_hdrs = _enroll(client, admin, "inst-cr-p1-3")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    bad_timestamps = [
        "2026-12-27T06:00:00+00:99",
        "2026-12-27T06:00:00-24:00",
        "0001-01-01T00:00:00+01:00",
        "9999-12-31T23:59:59-01:00",
    ]
    events = [_event("ev-p1-3-good", "inst-cr-p1-3", 1, "op-p1-3-good", "2026-12-27T06:00:00Z")]
    for idx, ts in enumerate(bad_timestamps, start=2):
        events.append(_event(f"ev-p1-3-bad-{idx}", "inst-cr-p1-3", idx, f"op-p1-3-bad-{idx}", ts))

    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-cr-p1-3",
            "installationId": "inst-cr-p1-3",
            "firstSequence": 1,
            "lastSequence": len(events),
            "catalogIdentityState": "known",
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": events,
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["acceptedEventIds"] == ["ev-p1-3-good"]
    rejected = {item["eventId"]: item for item in body["rejectedEvents"]}
    for idx in range(2, 2 + len(bad_timestamps)):
        eid = f"ev-p1-3-bad-{idx}"
        assert eid in rejected, f"expected {eid} rejected, got body={body}"
        assert rejected[eid]["errorCode"] == "INVALID_EVENT_TIMESTAMP"
        assert rejected[eid]["permanent"] is True

    # Preview filter MUST return 400 (never 500) for all 4 bad timestamps.
    for ts in bad_timestamps:
        for key in ("from", "to"):
            pr = client.post(
                "/api/v1/measurements/historical-resolution/preview",
                json={"historicalCatalogDigest": cat["contentDigest"], "reason": "bad ts filter", key: ts},
                headers=admin,
            )
            assert pr.status_code == 400, f"expected 400 for {key}={ts}, got {pr.status_code}: {pr.text}"

    # Legacy DB backfill MUST mark bad/overflowing timestamps as invalid_legacy without mutating raw occurred_at.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        for idx, ts in enumerate(bad_timestamps, start=10):
            cur.execute(
                app.state.db.adapt_sql(
                    "INSERT INTO telemetry_events "
                    "(event_id, organization_id, installation_id, sequence, schema_version, event_type, severity, source, "
                    "occurred_at, received_at, catalog_identity_state, measurement_eligible, measurement_classification) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    f"ev-p1-3-legacy-{idx}",
                    "org-cr-p1-3",
                    "inst-cr-p1-3",
                    idx,
                    1,
                    "business.item.verified",
                    "info",
                    "extension",
                    ts,
                    "2026-12-27T06:05:00Z",
                    "legacy_unknown",
                    0,
                    "historical_contract_required",
                ),
            )

    app.state.db.ensure_phase10_3r52e_schema()
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT event_id, occurred_at, occurred_at_us, timestamp_quality "
                "FROM telemetry_events WHERE event_id LIKE 'ev-p1-3-legacy-%' ORDER BY event_id"
            )
        )
        legacy_rows = cur.fetchall()
    assert len(legacy_rows) == len(bad_timestamps)
    for row, orig_ts in zip(legacy_rows, bad_timestamps, strict=True):
        d = (
            dict(row)
            if hasattr(row, "keys")
            else {"event_id": row[0], "occurred_at": row[1], "occurred_at_us": row[2], "timestamp_quality": row[3]}
        )
        assert d["occurred_at"] == orig_ts
        assert d["occurred_at_us"] is None
        assert d["timestamp_quality"] == "invalid_legacy"

    p_ok = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "legacy invalid ts excluded",
            "from": "2026-12-27T00:00:00Z",
            "to": "2026-12-27T23:59:59Z",
        },
        headers=admin,
    )
    assert p_ok.status_code == 200, p_ok.text
    assert p_ok.json()["excludedInvalidTimestampCount"] == len(bad_timestamps)
