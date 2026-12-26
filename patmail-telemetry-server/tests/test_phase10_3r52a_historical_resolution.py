"""Phase 10.3-R5.2A A04: Controlled Historical Unknown-Identity Resolution & 10-Stage Data Conservation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str, org_id: str = "org-a04") -> tuple[TestClient, Any, dict[str, str], dict[str, str], dict[str, Any]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="a04-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "a04-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-a04",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-a04-1",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}
    cat = client.get("/api/v1/measurement-catalog", headers=admin_headers).json()["catalog"]
    return client, app, admin_headers, inst_headers, cat


def _item_ev(
    event_id: str,
    seq: int,
    op_id: str,
    *,
    wf_id: str = "patent-annuity-verification",
    metric_id: str = "annuity_verified",
    unit: str = "checked_record",
    mv: int = 2,
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-a04-1",
        "sequence": seq,
        "occurredAt": "2026-12-26T06:00:00Z",
        "eventType": "business.item.verified",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": wf_id, "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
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


def _verified_count(client: TestClient, headers: dict[str, str]) -> int:
    ov = client.get("/api/v1/metrics/overview", headers=headers).json()
    return int(ov.get("verifiedItems") or 0)


def test_a04_ten_stage_historical_resolution_and_data_conservation(managed_db_url: str) -> None:
    client, _app, admin_headers, inst_headers, cat = _setup(managed_db_url)
    digest = cat["contentDigest"]

    # Stage 1: Baseline empty
    assert _verified_count(client, admin_headers) == 0
    assert client.get("/api/v1/reconciliation", headers=admin_headers).json()["consistent"] is True

    # Stage 2: Ingest 2 trusted known events (op_known_1, op_known_2)
    r_known = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-known",
            "installationId": "inst-a04-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": digest,
            "extensionVersion": "2.0.0",
            "events": [
                _item_ev("ev-k-1", 1, "op_known_1"),
                _item_ev("ev-k-2", 2, "op_known_2"),
            ],
        },
        headers=inst_headers,
    )
    assert r_known.status_code == 200
    assert _verified_count(client, admin_headers) == 2

    # Stage 3: Ingest 3 legacy_unknown events (1 conflicts with op_known_1!)
    r_leg = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-legacy",
            "installationId": "inst-a04-1",
            "firstSequence": 3,
            "lastSequence": 5,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _item_ev("ev-u-1", 3, "op_leg_1"),
                _item_ev("ev-u-2", 4, "op_leg_2"),
                _item_ev("ev-u-conflict", 5, "op_known_1"),
            ],
        },
        headers=inst_headers,
    )
    assert r_leg.status_code == 200
    assert len(r_leg.json()["quarantinedEventIds"]) == 3
    assert _verified_count(client, admin_headers) == 2

    # Stage 4: Ordinary reclassify MUST skip all legacy_unknown events
    reclass = client.post("/api/v1/measurements/reclassify", headers=admin_headers).json()
    assert reclass["promoted"] == 0
    assert reclass["stillIsolated"] == 3
    assert _verified_count(client, admin_headers) == 2

    # Reject untrusted catalog digest
    r_bad_dig = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": "f" * 64, "reason": "bad digest test"},
        headers=admin_headers,
    )
    assert r_bad_dig.status_code == 404
    assert r_bad_dig.json()["detail"]["errorCode"] == "UNTRUSTED_HISTORICAL_CATALOG"

    # Stage 5: Preview (zero side effects; detects conflict on op_known_1)
    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": digest, "reason": "verified historical build"},
        headers=admin_headers,
    )
    assert prev.status_code == 200, prev.text
    pbody = prev.json()
    res_id = pbody["resolutionId"]
    scope_digest = pbody["scopeDigest"]
    cat_rev = pbody["catalogRevision"]
    assert pbody["status"] == "previewed"
    assert pbody["matchedEvents"] == 3
    assert pbody["eligibleEvents"] == 2
    assert pbody["skippedEvents"] == 1
    assert set(pbody["candidateEventIds"]) == {"ev-u-1", "ev-u-2"}
    assert _verified_count(client, admin_headers) == 2

    # Stage 6: Ingest post-preview legacy_unknown event (MUST NOT be silently included!)
    r_late = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-legacy-late",
            "installationId": "inst-a04-1",
            "firstSequence": 6,
            "lastSequence": 6,
            "catalogIdentityState": "legacy_unknown",
            "events": [_item_ev("ev-u-late", 6, "op_leg_late")],
        },
        headers=inst_headers,
    )
    assert r_late.status_code == 200

    # Stage 7: Apply (ONLY ev-u-1 and ev-u-2 promoted -> verified == 4)
    app_resp = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={"resolutionId": res_id, "expectedScopeDigest": scope_digest, "expectedCatalogRevision": cat_rev},
        headers={**admin_headers, "Idempotency-Key": "idem-hres-1"},
    )
    assert app_resp.status_code == 200, app_resp.text
    assert app_resp.json()["status"] == "applied"
    assert _verified_count(client, admin_headers) == 4

    # Verify original catalog_identity_state is STRICTLY preserved as 'legacy_unknown'!
    with _app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            _app.state.db.adapt_sql(
                "SELECT event_id, catalog_identity_state, measurement_classification, resolution_id "
                "FROM telemetry_events WHERE event_id IN (?, ?, ?)"
            ),
            ("ev-u-1", "ev-u-2", "ev-u-late"),
        )
        rows = {str(r["event_id"]): dict(r) for r in cur.fetchall()}
    assert rows["ev-u-1"]["catalog_identity_state"] == "legacy_unknown"
    assert rows["ev-u-1"]["measurement_classification"] == "resolved_historical"
    assert rows["ev-u-1"]["resolution_id"] == res_id
    assert rows["ev-u-late"]["resolution_id"] is None

    # Stage 8: Idempotent replay of apply -> NO double count
    replay = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={"resolutionId": res_id, "expectedScopeDigest": scope_digest, "expectedCatalogRevision": cat_rev},
        headers={**admin_headers, "Idempotency-Key": "idem-hres-1"},
    )
    assert replay.status_code == 200
    assert replay.json()["idempotentReplay"] is True
    assert _verified_count(client, admin_headers) == 4

    # Different idempotency key -> 409 Conflict
    diff_key = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={"resolutionId": res_id, "expectedScopeDigest": scope_digest, "expectedCatalogRevision": cat_rev},
        headers={**admin_headers, "Idempotency-Key": "idem-hres-DIFFERENT"},
    )
    assert diff_key.status_code == 409

    # Stage 9: Revoke -> reverts projections cleanly back to Stage 2 (verified == 2)
    rev = client.post(
        f"/api/v1/measurements/historical-resolution/{res_id}/revoke",
        json={"reason": "operator correction"},
        headers=admin_headers,
    )
    assert rev.status_code == 200
    assert rev.json()["status"] == "revoked"
    assert _verified_count(client, admin_headers) == 2

    # Idempotent revoke replay
    rev2 = client.post(
        f"/api/v1/measurements/historical-resolution/{res_id}/revoke",
        json={"reason": "operator correction"},
        headers=admin_headers,
    )
    assert rev2.status_code == 200
    assert rev2.json()["idempotentReplay"] is True

    # Stage 10: Independent reconciliation consistent!
    assert client.get("/api/v1/reconciliation", headers=admin_headers).json()["consistent"] is True


def test_a04_expired_preview_and_rbac_org_isolation(managed_db_url: str) -> None:
    client, app, admin_headers, inst_headers, cat = _setup(managed_db_url)
    digest = cat["contentDigest"]

    client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-exp",
            "installationId": "inst-a04-1",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "legacy_unknown",
            "events": [_item_ev("ev-exp-1", 1, "op_exp_1")],
        },
        headers=inst_headers,
    )

    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": digest, "reason": "expiry test"},
        headers=admin_headers,
    )
    assert prev.status_code == 200
    res_id = prev.json()["resolutionId"]
    exp_scope = prev.json()["scopeDigest"]
    exp_rev = prev.json()["catalogRevision"]

    # Viewer denied policy:write
    viewer = {**admin_headers, "X-Role": "viewer"}
    assert (
        client.post(
            "/api/v1/measurements/historical-resolution/preview",
            json={"historicalCatalogDigest": digest, "reason": "denied"},
            headers=viewer,
        ).status_code
        == 403
    )

    # Other org cannot inspect or apply
    other_org = {**admin_headers, "X-Org-Id": "org-other"}
    assert client.get(f"/api/v1/measurements/historical-resolution/{res_id}", headers=other_org).status_code == 404

    # Force expiry -> apply returns 409 PREVIEW_EXPIRED
    past = (datetime.now(UTC) - timedelta(minutes=5)).isoformat().replace("+00:00", "Z")
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE historical_resolution_batches SET expires_at = ? WHERE resolution_id = ?"),
            (past, res_id),
        )
    exp_apply = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={"resolutionId": res_id, "expectedScopeDigest": exp_scope, "expectedCatalogRevision": exp_rev},
        headers={**admin_headers, "Idempotency-Key": "idem-exp"},
    )
    assert exp_apply.status_code == 409
    assert exp_apply.json()["detail"]["errorCode"] == "PREVIEW_EXPIRED"
