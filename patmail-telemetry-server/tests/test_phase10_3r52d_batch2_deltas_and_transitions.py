"""Phase 10.3-R5.2D Batch 2: D04 (overlapping preview delta guard + replay actualDelta) & D05 (outcome transitions)."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str, org_id: str) -> tuple[TestClient, dict[str, str], dict[str, str], dict[str, Any]]:
    app = create_app(
        Settings(
            database_url=db_url,
            environment="test",
            admin_api_key="d04-admin-key",
            allow_dev_header_auth=True,
            max_batch_events=500,
            max_batch_bytes=512_000,
            max_decompressed_bytes=2_048_000,
            default_org_id=org_id,
        )
    )
    client = TestClient(app)
    admin = {"X-Admin-Key": "d04-admin-key", "X-Org-Id": org_id, "X-Role": "system_admin", "X-Actor-Id": "admin-d04"}
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-1", "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "1.9.0"},
    )
    assert inst.status_code == 200
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    return client, admin, {"Authorization": f"Bearer {inst.json()['token']}"}, cat


def _ev(
    event_id: str,
    seq: int,
    op_id: str,
    occurred_at: str,
    *,
    event_type: str = "business.item.verified",
    certainty: str = "confirmed",
    outcome_status: str = "success",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": "inst-1",
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
        "outcome": {"status": outcome_status, "certainty": certainty},
        "metrics": {"itemCount": 1},
        "attributes": {
            "metricId": "annuity_verified",
            "businessUnit": "checked_record",
            "measurementVersion": 2,
            "operationId": op_id,
            "businessItemId": op_id,
        },
    }


def test_d04_overlapping_previews_reject_drifted_delta_and_replay_preserves_actual_delta(managed_db_url: str) -> None:
    client, admin, inst_hdrs, cat = _setup(managed_db_url, "org-d04")
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d04",
            "installationId": "inst-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _ev("ev-d04-a", 1, "op-shared", "2026-12-26T06:00:00Z"),
                _ev("ev-d04-b", 2, "op-shared", "2026-12-26T08:00:00Z"),
            ],
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200

    p_a = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "batch A",
            "from": "2026-12-26T05:00:00Z",
            "to": "2026-12-26T07:00:00Z",
        },
        headers=admin,
    ).json()
    p_b = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "batch B",
            "from": "2026-12-26T07:00:00Z",
            "to": "2026-12-26T09:00:00Z",
        },
        headers=admin,
    ).json()
    assert p_a["estimatedDelta"]["expectedOutcomeDelta"] == {"verified": 1}
    assert p_b["estimatedDelta"]["expectedOutcomeDelta"] == {"verified": 1}

    a1 = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p_a["resolutionId"],
            "expectedScopeDigest": p_a["scopeDigest"],
            "expectedCatalogRevision": p_a["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "k-d04-a"},
    )
    assert a1.status_code == 200, a1.text
    assert a1.json()["actualDelta"] == {"verified": 1}

    # Idempotent replay MUST preserve actualDelta!
    a1_rep = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p_a["resolutionId"],
            "expectedScopeDigest": p_a["scopeDigest"],
            "expectedCatalogRevision": p_a["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "k-d04-a"},
    )
    assert a1_rep.status_code == 200, a1_rep.text
    assert a1_rep.json()["idempotentReplay"] is True
    assert a1_rep.json()["actualDelta"] == {"verified": 1}

    # Applying stale overlapping preview B MUST return 409 (NOT 200 with empty actualDelta)!
    b1 = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p_b["resolutionId"],
            "expectedScopeDigest": p_b["scopeDigest"],
            "expectedCatalogRevision": p_b["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "k-d04-b"},
    )
    assert b1.status_code == 409, b1.text
    assert b1.json()["detail"]["errorCode"] in ("RESOLUTION_DELTA_MISMATCH", "RESOLUTION_CANDIDATE_CONFLICT")


def test_d05_pending_and_failed_upgrade_to_verified_and_newer_known_blocks(managed_db_url: str) -> None:
    client, admin, inst_hdrs, cat = _setup(managed_db_url, "org-d05")
    # Earlier known pending (05:00Z) & failed (05:00Z), plus NEWER known failed (07:00Z)
    r_k = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d05-k",
            "installationId": "inst-1",
            "firstSequence": 1,
            "lastSequence": 3,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                _ev(
                    "ev-kp",
                    1,
                    "op-pend",
                    "2026-12-26T05:00:00Z",
                    event_type="business.item.pending",
                    certainty="unconfirmed",
                    outcome_status="unknown",
                ),
                _ev(
                    "ev-kf",
                    2,
                    "op-fail",
                    "2026-12-26T05:00:00Z",
                    event_type="business.item.failed",
                    certainty="confirmed",
                    outcome_status="failed",
                ),
                _ev(
                    "ev-knew",
                    3,
                    "op-blocked",
                    "2026-12-26T07:00:00Z",
                    event_type="business.item.failed",
                    certainty="confirmed",
                    outcome_status="failed",
                ),
            ],
        },
        headers=inst_hdrs,
    )
    assert r_k.status_code == 200, r_k.text

    # Later legacy_unknown verified (06:00Z) on op-pend & op-fail MUST upgrade; op-blocked MUST stay blocked!
    r_l = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-d05-l",
            "installationId": "inst-1",
            "firstSequence": 4,
            "lastSequence": 6,
            "catalogIdentityState": "legacy_unknown",
            "events": [
                _ev("ev-lp", 4, "op-pend", "2026-12-26T06:00:00Z"),
                _ev("ev-lf", 5, "op-fail", "2026-12-26T06:00:00Z"),
                _ev("ev-lb", 6, "op-blocked", "2026-12-26T06:00:00Z"),
            ],
        },
        headers=inst_hdrs,
    )
    assert r_l.status_code == 200, r_l.text

    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "upgrade pending/failed"},
        headers=admin,
    )
    assert prev.status_code == 200, prev.text
    p = prev.json()
    assert sorted(p["candidateEventIds"]) == ["ev-lf", "ev-lp"]
    assert p["estimatedDelta"]["expectedOutcomeDelta"] == {"pending": -1, "failed": -1, "verified": 2}
    assert p["estimatedDelta"]["skipReasons"].get("conflict_newer_trusted_operation") == 1

    ap = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p["resolutionId"],
            "expectedScopeDigest": p["scopeDigest"],
            "expectedCatalogRevision": p["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "k-d05-1"},
    )
    assert ap.status_code == 200, ap.text
    assert ap.json()["actualDelta"] == {"pending": -1, "failed": -1, "verified": 2}
