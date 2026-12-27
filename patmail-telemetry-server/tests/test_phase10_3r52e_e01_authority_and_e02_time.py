"""Phase 10.3-R5.2E Batch A: E01 (authoritative catalog state & multi-dim delta) & E02 (RFC3339 timestamps)."""

from __future__ import annotations

import copy
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_app(db_url: str, org_id: str = "org-e01") -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="r52e-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "r52e-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-r52e",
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


def _legacy_event(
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


# ---------------- E01 ----------------


def test_e01_regressed_pointer_blocks_stale_rev1_preview_apply(managed_db_url: str) -> None:
    """Repro #1: rev1 preview -> activate rev2 -> regress pointer to rev1 (history stays rev2) -> apply MUST fail."""
    client, app, admin = _make_app(managed_db_url, "org-e01-reg")
    inst_hdrs = _enroll(client, admin, "inst-e01-reg")
    cat1 = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-e01-reg",
            "installationId": "inst-e01-reg",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [_legacy_event("ev-e01-reg-1", "inst-e01-reg", 1, "op-e01-reg-1", "2026-12-26T06:00:00Z")],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200

    p1 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat1["contentDigest"], "reason": "rev1 preview"},
        headers=admin,
    )
    assert p1.status_code == 200, p1.text
    preview = p1.json()

    cat2 = _extra_wf_catalog(cat1, "e01-reg-rev2", "e01-reg-wf")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    # Fault injection: regress singleton pointer back to rev1 while history remains at rev2.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET revision = 1, active_digest = ? WHERE id = 'singleton'"),
            (cat1["contentDigest"],),
        )

    assert client.get("/api/v1/telemetry/config").status_code == 503
    ov_before = client.get("/api/v1/metrics/overview", headers=admin).json()
    assert ov_before["catalogSnapshotConsistent"] is False

    apply_res = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": preview["resolutionId"],
            "expectedScopeDigest": preview["scopeDigest"],
            "expectedCatalogRevision": preview["catalogRevision"],
            "reason": "must fail under regressed pointer",
        },
        headers={**admin, "Idempotency-Key": "idem-e01-reg-1"},
    )
    assert apply_res.status_code in (409, 503), apply_res.text
    assert _verified_total(client, admin) == 0


def test_e01_pointer_ahead_of_history_rejected(managed_db_url: str) -> None:
    """Repro #2: rev2 normal -> pointer set to rev3 pointing to rev1 digest -> all catalog-dependent routes reject."""
    client1, app1, admin1 = _make_app(managed_db_url, "org-e01-ahead")
    inst_hdrs = _enroll(client1, admin1, "inst-e01-ahead")
    cat1 = client1.get("/api/v1/measurement-catalog", headers=admin1).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "e01-ahead-rev2", "e01-ahead-wf")
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin1).status_code == 200

    with app1.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app1.state.db.adapt_sql(
                "UPDATE measurement_catalog_state SET revision = 3, active_digest = ? WHERE id = 'singleton'"
            ),
            (cat1["contentDigest"],),
        )

    for c, adm in [(client1, admin1), _make_app(managed_db_url, "org-e01-ahead")[::2]]:
        assert c.get("/api/v1/telemetry/config").status_code == 503
        assert c.get("/api/v1/measurement-catalog", headers=adm).status_code == 503
        assert (
            c.post(
                "/api/v1/measurements/historical-resolution/preview",
                json={"historicalCatalogDigest": cat1["contentDigest"], "reason": "ahead"},
                headers=adm,
            ).status_code
            == 503
        )
        assert c.post("/api/v1/measurements/reclassify", headers=adm).status_code == 503
        ov = c.get("/api/v1/metrics/overview", headers=adm).json()
        assert ov["catalogSnapshotConsistent"] is False
        assert ov["catalogHealth"]["lastReloadErrorCode"] == "CATALOG_REVISION_AHEAD"

    batch_res = client1.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-e01-ahead",
            "installationId": "inst-e01-ahead",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "known",
            "catalogVersion": cat1["catalogVersion"],
            "catalogDigest": cat1["contentDigest"],
            "events": [_legacy_event("ev-ahead-1", "inst-e01-ahead", 1, "op-ahead-1", "2026-12-26T06:00:00Z")],
        },
        headers=inst_hdrs,
    )
    assert batch_res.status_code == 503


def test_e01_missing_history_with_pointer_and_versions_rejected(managed_db_url: str) -> None:
    """Repro #3: rev2 normal -> delete all history rows -> restart MUST return 503 and NOT publish catalog."""
    client1, app1, admin1 = _make_app(managed_db_url, "org-e01-nohist")
    cat1 = client1.get("/api/v1/measurement-catalog", headers=admin1).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "e01-nohist-rev2", "e01-nohist-wf")
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin1).status_code == 200

    with app1.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_history")

    client2, app2, admin2 = _make_app(managed_db_url, "org-e01-nohist")
    assert client2.get("/api/v1/telemetry/config").status_code == 503
    h2 = app2.state.catalog_service.health_snapshot()
    assert h2["snapshotConsistent"] is False
    assert h2["lastReloadErrorCode"] == "CATALOG_HISTORY_MISSING"


def test_e01_deleted_pointer_and_history_with_versions_does_not_reseed(managed_db_url: str) -> None:
    """Repro #4: rev2 normal -> delete pointer AND history while keeping versions -> restart MUST NOT reseed rev1."""
    client1, app1, admin1 = _make_app(managed_db_url, "org-e01-noseed")
    cat1 = client1.get("/api/v1/measurement-catalog", headers=admin1).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "e01-noseed-rev2", "e01-noseed-wf")
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin1).status_code == 200

    with app1.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_state WHERE id = 'singleton'")
        cur.execute("DELETE FROM measurement_catalog_history")

    client2, app2, _admin2 = _make_app(managed_db_url, "org-e01-noseed")
    assert client2.get("/api/v1/telemetry/config").status_code == 503
    with app2.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM measurement_catalog_state")
        row = cur.fetchone()
        cnt = int(row[0] if not isinstance(row, dict) else next(iter(row.values())))
        assert cnt == 0, "MUST NOT reseed singleton pointer when measurement_catalog_versions is non-empty"


def test_e01_health_auto_converges_on_legit_refresh(managed_db_url: str) -> None:
    client_a, _app_a, admin_a = _make_app(managed_db_url, "org-e01-conv")
    client_b, _app_b, admin_b = _make_app(managed_db_url, "org-e01-conv")

    cat1 = client_a.get("/api/v1/measurement-catalog", headers=admin_a).json()["catalog"]
    cat2 = _extra_wf_catalog(cat1, "e01-conv-rev2", "e01-conv-wf")
    assert client_a.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin_a).status_code == 200

    # Instance B queries ONLY /api/v1/metrics/overview (no prior /config call) and must auto-converge.
    ov_b = client_b.get("/api/v1/metrics/overview", headers=admin_b)
    assert ov_b.status_code == 200
    health = ov_b.json()["catalogHealth"]
    assert health["snapshotConsistent"] is True
    assert health["databaseRevision"] == 2
    assert health["runtimeRevision"] == 2


def test_e01_multidim_delta_drift_detected(managed_db_url: str) -> None:
    """Two distinct metrics/units shift in opposite directions leaving total verified unchanged -> apply MUST return 409."""
    client, app, admin = _make_app(managed_db_url, "org-e01-dim")
    inst_hdrs = _enroll(client, admin, "inst-e01-dim")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    # Seed 06:00Z pending and 08:00Z verified events for two distinct workflows/metrics/units.
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-e01-dim",
            "installationId": "inst-e01-dim",
            "firstSequence": 1,
            "lastSequence": 4,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _legacy_event(
                    "ev-dim-a-pend",
                    "inst-e01-dim",
                    1,
                    "op-dim-a",
                    "2026-12-26T06:00:00Z",
                    workflow_id="patent-annuity-verification",
                    metric_id="annuity_verified",
                    business_unit="checked_record",
                    measurement_version=2,
                    event_type="business.item.pending",
                    outcome_status="waiting_for_confirmation",
                    certainty="unconfirmed",
                ),
                _legacy_event(
                    "ev-dim-b-pend",
                    "inst-e01-dim",
                    2,
                    "op-dim-b",
                    "2026-12-26T06:00:00Z",
                    workflow_id="hague",
                    metric_id="hague_draft_save",
                    business_unit="hague_draft",
                    measurement_version=1,
                    event_type="business.item.pending",
                    outcome_status="waiting_for_confirmation",
                    certainty="unconfirmed",
                ),
                _legacy_event(
                    "ev-dim-a-ver",
                    "inst-e01-dim",
                    3,
                    "op-dim-a",
                    "2026-12-26T08:00:00Z",
                    workflow_id="patent-annuity-verification",
                    metric_id="annuity_verified",
                    business_unit="checked_record",
                    measurement_version=2,
                ),
                _legacy_event(
                    "ev-dim-b-ver",
                    "inst-e01-dim",
                    4,
                    "op-dim-b",
                    "2026-12-26T08:00:00Z",
                    workflow_id="hague",
                    metric_id="hague_draft_save",
                    business_unit="hague_draft",
                    measurement_version=1,
                ),
            ],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text

    p_a = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "workflowId": "patent-annuity-verification",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
            "reason": "seed op-dim-a pending",
        },
        headers=admin,
    )
    assert p_a.status_code == 200, p_a.text
    a_prev = p_a.json()
    assert (
        client.post(
            "/api/v1/measurements/historical-resolution/apply",
            json={
                "resolutionId": a_prev["resolutionId"],
                "expectedScopeDigest": a_prev["scopeDigest"],
                "expectedCatalogRevision": a_prev["catalogRevision"],
            },
            headers={**admin, "Idempotency-Key": "idem-e01-dim-a"},
        ).status_code
        == 200
    )

    p = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "dim baseline",
            "from": "2026-12-26T07:30:00Z",
            "to": "2026-12-26T08:30:00Z",
        },
        headers=admin,
    )
    assert p.status_code == 200, p.text
    preview = p.json()
    assert preview["estimatedDelta"]["expectedOutcomeDelta"] == {"pending": -1, "verified": 2}
    assert len(preview["estimatedDelta"]["expectedDimensionDelta"]) == 2

    # Swap baseline: revoke annuity pending, apply hague pending -> aggregate delta identical, dimensions shifted.
    assert (
        client.post(
            f"/api/v1/measurements/historical-resolution/{a_prev['resolutionId']}/revoke",
            json={"reason": "swap baseline"},
            headers=admin,
        ).status_code
        == 200
    )
    p_b = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "workflowId": "hague",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
            "reason": "seed op-dim-b pending",
        },
        headers=admin,
    )
    assert p_b.status_code == 200, p_b.text
    b_prev = p_b.json()
    assert (
        client.post(
            "/api/v1/measurements/historical-resolution/apply",
            json={
                "resolutionId": b_prev["resolutionId"],
                "expectedScopeDigest": b_prev["scopeDigest"],
                "expectedCatalogRevision": b_prev["catalogRevision"],
            },
            headers={**admin, "Idempotency-Key": "idem-e01-dim-b"},
        ).status_code
        == 200
    )

    ap_main = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": preview["resolutionId"],
            "expectedScopeDigest": preview["scopeDigest"],
            "expectedCatalogRevision": preview["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-e01-dim-main"},
    )
    assert ap_main.status_code == 409, ap_main.text
    assert ap_main.json()["detail"]["errorCode"] == "RESOLUTION_DELTA_MISMATCH"
    assert _verified_total(client, admin) == 0
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT event_id, measurement_eligible, resolution_id FROM telemetry_events "
                "WHERE event_id IN ('ev-dim-a-ver', 'ev-dim-b-ver')"
            )
        )
        for row in cur.fetchall():
            d = (
                dict(row)
                if hasattr(row, "keys")
                else {"event_id": row[0], "measurement_eligible": row[1], "resolution_id": row[2]}
            )
            assert int(d["measurement_eligible"] or 0) == 0
            assert d["resolution_id"] is None


# ---------------- E02 ----------------


def test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid(managed_db_url: str) -> None:
    client, _app, admin = _make_app(managed_db_url, "org-e02-ing")
    inst_hdrs = _enroll(client, admin, "inst-e02-ing")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-e02-ing",
            "installationId": "inst-e02-ing",
            "firstSequence": 1,
            "lastSequence": 2,
            "catalogIdentityState": "known",
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                _legacy_event("ev-e02-good", "inst-e02-ing", 1, "op-e02-good", "2026-12-26T06:00:00Z"),
                _legacy_event("ev-e02-bad", "inst-e02-ing", 2, "op-e02-bad", "2026-12-26T06:05:XXZ"),
            ],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert "ev-e02-good" in body["acceptedEventIds"]
    rejected = {e["eventId"]: e for e in body["rejectedEvents"]}
    assert "ev-e02-bad" in rejected
    assert rejected["ev-e02-bad"]["errorCode"] == "INVALID_EVENT_TIMESTAMP"
    assert rejected["ev-e02-bad"]["permanent"] is True


def test_e02_empty_string_naive_reversed_and_extreme_filters(managed_db_url: str) -> None:
    client, _app, admin = _make_app(managed_db_url, "org-e02-flt")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    digest = cat["contentDigest"]

    for bad in [
        {"from": ""},
        {"to": "   "},
        {"from": "2026-12-26T06:00:00"},
        {"from": "2026-12-26T09:00:00Z", "to": "2026-12-26T05:00:00Z"},
    ]:
        res = client.post(
            "/api/v1/measurements/historical-resolution/preview",
            json={"historicalCatalogDigest": digest, "reason": "bad filter", **bad},
            headers=admin,
        )
        assert res.status_code == 400, f"expected 400 for {bad}, got {res.status_code}: {res.text}"

    extreme = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": digest,
            "reason": "extreme valid",
            "from": "0001-01-01T00:00:00Z",
            "to": "9999-12-31T23:59:59Z",
        },
        headers=admin,
    )
    assert extreme.status_code == 200, extreme.text


def test_e02_legacy_corrupt_timestamp_does_not_500_and_reports_excluded(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-e02-corrupt")
    inst_hdrs = _enroll(client, admin, "inst-e02-corrupt")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    # Insert one valid legacy event through API.
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-e02-corrupt",
            "installationId": "inst-e02-corrupt",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [_legacy_event("ev-e02-v", "inst-e02-corrupt", 1, "op-e02-v", "2026-12-26T06:00:00Z")],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200

    # Simulate legacy DB row with corrupt occurred_at (before new ingest validation existed).
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "INSERT INTO telemetry_events "
                "(event_id, organization_id, installation_id, sequence, schema_version, event_type, severity, source, "
                "occurred_at, received_at, catalog_identity_state, measurement_eligible, measurement_classification) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                "ev-e02-legacy-bad",
                "org-e02-corrupt",
                "inst-e02-corrupt",
                2,
                1,
                "business.item.verified",
                "info",
                "extension",
                "2026-12-26T06:05:XXZ",
                "2026-12-26T06:05:00Z",
                "legacy_unknown",
                0,
                "historical_contract_required",
            ),
        )

    # Re-run idempotent migration backfill twice to confirm resumability & no mutation of raw occurred_at.
    app.state.db.ensure_phase10_3r52e_schema()
    app.state.db.ensure_phase10_3r52e_schema()

    p = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "legacy corrupt check",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
        },
        headers=admin,
    )
    assert p.status_code == 200, p.text
    body = p.json()
    assert body["candidateEventIds"] == ["ev-e02-v"]
    assert body["excludedInvalidTimestampCount"] == 1
